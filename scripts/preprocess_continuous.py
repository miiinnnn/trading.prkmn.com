"""
Multi-Symbol (NQ & ES) 1-minute Continuous Contract Preprocessor.

Reads Databento GLBX.MDP3 ohlcv-1m DBN (.dbn.zst) data and produces
TradingView-compatible continuous 1-minute OHLCV datasets:
  - Excludes calendar spreads (keeps outright contracts <SYM>[HMUZ]<year>)
  - Canonicalizes single-digit year codes into 4-digit years (e.g. NQZ2010 vs NQZ2020)
    so multi-decade (2010-2026+) datasets never collide
  - Determines front-month contract per CME Globex trading session (18:00 ET rollover)
    using monotonic forward-only daily volume rollover
  - Computes additive back-adjustment (B-ADJ) using the last common timestamp
    spread (new_close - old_close) prior to each rollover
  - Outputs:
      * data/processed/<sym>_1m_continuous.parquet
      * data/processed/<sym>_1m_rollovers.json
"""

from __future__ import annotations

import argparse
import json
import zipfile
from pathlib import Path

import databento as db
import numpy as np
import pandas as pd


MONTH_MAP = {"H": 3, "M": 6, "U": 9, "Z": 12}
SYMBOL_DESC = {
    "NQ": "E-mini Nasdaq-100 Futures Continuous 1m OHLCV (Volume-based monotonic rollover, Additive B-ADJ)",
    "ES": "E-mini S&P 500 Futures Continuous 1m OHLCV (Volume-based monotonic rollover, Additive B-ADJ)",
}


def canonicalize_symbols(symbols: pd.Series, ts_et: pd.DatetimeIndex, root_sym: str) -> pd.Series:
    """Convert <SYM>[HMUZ]<1-or-2-digit-year> into decade-safe <SYM>[HMUZ]<YYYY> using observation year."""
    prefix_len = len(root_sym)
    month_code = symbols.str[prefix_len]
    year_num = symbols.str[prefix_len + 1 :].astype(np.int32).to_numpy()
    obs_year = ts_et.year.to_numpy(dtype=np.int32)
    obs_month = ts_et.month.to_numpy(dtype=np.int32)

    diff = (year_num - (obs_year % 10)) % 10
    exp_year = np.where(
        year_num >= 1000,
        year_num,
        np.where(
            year_num >= 10,
            2000 + year_num,
            np.where((diff == 9) & (obs_month <= 2), obs_year - 1, obs_year + diff),
        ),
    )
    return root_sym + month_code + pd.Series(exp_year, index=symbols.index).astype(str)


def make_contract_sort_key(root_sym: str):
    plen = len(root_sym)

    def _key(symbol: str) -> tuple[int, int]:
        month_code = symbol[plen]
        year_val = int(symbol[plen + 1 :])
        if year_val < 10:
            year = 2020 + year_val
        elif year_val < 100:
            year = 2000 + year_val
        else:
            year = year_val
        return (year, MONTH_MAP[month_code])

    return _key


def extract_dbn_if_needed(zip_path: Path, raw_dir: Path, root_sym: str) -> Path:
    """Extract .dbn.zst from the Databento zip archive with symbol prefix to avoid collisions."""
    raw_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        dbn_names = [n for n in zf.namelist() if n.endswith(".dbn.zst") or n.endswith(".dbn")]
        if not dbn_names:
            raise FileNotFoundError(f"No .dbn(.zst) file found inside {zip_path}")
        dbn_name = dbn_names[0]
        prefixed_target = raw_dir / f"{root_sym.lower()}_{Path(dbn_name).name}"
        legacy_target = raw_dir / Path(dbn_name).name
        if prefixed_target.exists():
            return prefixed_target
        if root_sym == "ES" and legacy_target.exists():
            return legacy_target
        print(f"Extracting {dbn_name} -> {prefixed_target} ...")
        with zf.open(dbn_name) as src, open(prefixed_target, "wb") as dst:
            while True:
                chunk = src.read(16 * 1024 * 1024)
                if not chunk:
                    break
                dst.write(chunk)
        return prefixed_target


def build_continuous(dbn_path: Path, out_dir: Path, root_sym: str) -> None:
    root_sym = root_sym.upper()
    outright_pattern = rf"^{root_sym}[HMUZ]\d+$"
    sort_key = make_contract_sort_key(root_sym)

    print(f"[{root_sym}] Loading DBN store: {dbn_path}")
    store = db.DBNStore.from_file(str(dbn_path))
    df = store.to_df()

    total_rows = len(df)
    outright_mask = df["symbol"].str.match(outright_pattern)
    df = df.loc[outright_mask, ["open", "high", "low", "close", "volume", "symbol"]].copy()
    print(f"[{root_sym}] Filtered outrights: {len(df):,} / {total_rows:,} rows")

    df.index = pd.to_datetime(df.index, utc=True)
    df.index.name = "ts_event"
    df = df.sort_index()

    ts_et = df.index.tz_convert("America/New_York")
    df["symbol"] = canonicalize_symbols(df["symbol"], ts_et, root_sym)
    df["trade_date"] = (ts_et + pd.Timedelta(hours=6)).date

    daily_vol = df.groupby(["trade_date", "symbol"])["volume"].sum().unstack(fill_value=0)
    sorted_syms = sorted(daily_vol.columns, key=sort_key)
    daily_vol = daily_vol[sorted_syms]

    active_contract_by_date: dict = {}
    rollovers: list[dict] = []
    current_sym: str | None = None

    for trade_date, row in daily_vol.iterrows():
        if current_sym is None:
            current_sym = str(row.idxmax())
        else:
            cur_idx = sorted_syms.index(current_sym)
            candidates = row.iloc[cur_idx:]
            best_sym = str(candidates.idxmax())
            if best_sym != current_sym and row[best_sym] > row[current_sym]:
                rollovers.append(
                    {
                        "trade_date": str(trade_date),
                        "from_symbol": current_sym,
                        "to_symbol": best_sym,
                        "from_day_volume": int(row[current_sym]),
                        "to_day_volume": int(row[best_sym]),
                    }
                )
                current_sym = best_sym
        active_contract_by_date[trade_date] = current_sym

    for roll in rollovers:
        roll_date = pd.Timestamp(roll["trade_date"]).date()
        old_sym = roll["from_symbol"]
        new_sym = roll["to_symbol"]

        pre_roll = df[df["trade_date"] < roll_date]
        old_s = pre_roll.loc[pre_roll["symbol"] == old_sym, "close"]
        new_s = pre_roll.loc[pre_roll["symbol"] == new_sym, "close"]

        common_ts = old_s.index.intersection(new_s.index)
        if len(common_ts) > 0:
            ref_ts = common_ts.max()
            old_px = float(old_s.loc[ref_ts])
            new_px = float(new_s.loc[ref_ts])
            method = "common_timestamp"
        else:
            ref_ts = old_s.index.max()
            old_px = float(old_s.iloc[-1])
            post_new = df[(df["trade_date"] >= roll_date) & (df["symbol"] == new_sym)]["open"]
            new_px = float(post_new.iloc[0])
            method = "fallback_open_close"

        spread = round(new_px - old_px, 4)
        roll["ref_ts_utc"] = ref_ts.isoformat()
        roll["old_close"] = old_px
        roll["new_close"] = new_px
        roll["spread"] = spread
        roll["method"] = method

    df["active_symbol"] = df["trade_date"].map(active_contract_by_date)
    cont = df.loc[df["symbol"] == df["active_symbol"]].copy()
    cont = cont.drop(columns=["active_symbol"])

    if cont.index.has_duplicates:
        cont = cont[~cont.index.duplicated(keep="last")]

    contract_order = [active_contract_by_date[daily_vol.index[0]]] + [
        r["to_symbol"] for r in rollovers
    ]
    spread_after = {r["from_symbol"]: r["spread"] for r in rollovers}

    cum_adj: dict[str, float] = {}
    running = 0.0
    for sym in reversed(contract_order):
        running += spread_after.get(sym, 0.0)
        cum_adj[sym] = round(running, 4)

    for roll in rollovers:
        roll["cumulative_adj_before"] = cum_adj[roll["from_symbol"]]
        roll["cumulative_adj_after"] = cum_adj[roll["to_symbol"]]

    adj_series = cont["symbol"].map(cum_adj).astype(np.float64)

    out_df = pd.DataFrame(
        {
            "time": (cont.index.astype("int64") // 10**9).astype(np.int64),
            "open": (cont["open"] + adj_series).round(2),
            "high": (cont["high"] + adj_series).round(2),
            "low": (cont["low"] + adj_series).round(2),
            "close": (cont["close"] + adj_series).round(2),
            "raw_open": cont["open"].round(2),
            "raw_high": cont["high"].round(2),
            "raw_low": cont["low"].round(2),
            "raw_close": cont["close"].round(2),
            "volume": cont["volume"].astype(np.int64),
            "symbol": cont["symbol"].astype(str),
            "adj_offset": adj_series.round(2),
        },
        index=cont.index,
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    sym_low = root_sym.lower()
    parquet_path = out_dir / f"{sym_low}_1m_continuous.parquet"
    rollover_path = out_dir / f"{sym_low}_1m_rollovers.json"

    out_df.to_parquet(parquet_path, compression="zstd", index=True)

    meta = {
        "instrument": f"{root_sym}1!",
        "description": SYMBOL_DESC.get(root_sym, f"{root_sym} Continuous 1m OHLCV"),
        "timezone": "UTC",
        "session_rollover_tz": "America/New_York (18:00 ET)",
        "start_utc": out_df.index[0].isoformat(),
        "end_utc": out_df.index[-1].isoformat(),
        "total_bars": int(len(out_df)),
        "contracts_count": len(contract_order),
        "contracts": contract_order,
        "rollovers": rollovers,
    }
    rollover_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    print(f"\n[{root_sym}] Saved continuous 1m data: {parquet_path} ({parquet_path.stat().st_size / 1e6:.2f} MB)")
    print(f"[{root_sym}] Saved rollover metadata : {rollover_path}")
    print(f"[{root_sym}] Total continuous 1m bars: {len(out_df):,}")
    print(f"[{root_sym}] Range (UTC)             : {out_df.index[0]} -> {out_df.index[-1]}")
    print(f"[{root_sym}] Contracts ({len(contract_order)})         : {contract_order[0]} .. {contract_order[-1]}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Preprocess Databento NQ/ES 1m futures into continuous series.")
    parser.add_argument("--symbol", default="NQ", choices=["NQ", "ES", "nq", "es"])
    parser.add_argument("--zip", type=Path, required=True, help="Path to Databento zip archive")
    parser.add_argument("--raw-dir", type=Path, default=Path("data/raw"))
    parser.add_argument("--out-dir", type=Path, default=Path("data/processed"))
    args = parser.parse_args()

    sym = args.symbol.upper()
    dbn_path = extract_dbn_if_needed(args.zip, args.raw_dir, sym)
    build_continuous(dbn_path, args.out_dir, sym)


if __name__ == "__main__":
    main()
