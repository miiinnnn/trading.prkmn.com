"""
ES (E-mini S&P 500 Futures) 1-minute Continuous Contract Preprocessor.

Reads Databento GLBX.MDP3 ohlcv-1m DBN (.dbn.zst) data and produces
TradingView-compatible continuous 1-minute OHLCV datasets:
  - Excludes calendar spreads (keeps outright contracts ES[HMUZ]<year>)
  - Canonicalizes single-digit year codes into 4-digit years (e.g. ESZ2010 vs ESZ2020)
    so multi-decade datasets never collide
  - Determines front-month contract per CME Globex trading session (18:00 ET rollover)
    using monotonic forward-only daily volume rollover
  - Computes additive back-adjustment (B-ADJ) using the last common timestamp
    spread (new_close - old_close) prior to each rollover so genuine session/weekend
    gaps are preserved while contract rollover jumps are removed
  - Outputs:
      * data/processed/es_1m_continuous.parquet  (both raw & back-adjusted OHLC + volume + contract)
      * data/processed/es_1m_rollovers.json      (rollover schedule & spread metadata)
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
OUTRIGHT_PATTERN = r"^ES[HMUZ]\d+$"


def canonicalize_symbols(symbols: pd.Series, ts_et: pd.DatetimeIndex) -> pd.Series:
    """Convert ES[HMUZ]<1-or-2-digit-year> into decade-safe ES[HMUZ]<YYYY> using observation year."""
    month_code = symbols.str[2]
    year_num = symbols.str[3:].astype(np.int32).to_numpy()
    obs_year = ts_et.year.to_numpy(dtype=np.int32)
    obs_month = ts_et.month.to_numpy(dtype=np.int32)

    # Single-digit year: resolve to nearest non-expired expiration year (>= obs_year)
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
    return "ES" + month_code + pd.Series(exp_year, index=symbols.index).astype(str)


def contract_sort_key(symbol: str) -> tuple[int, int]:
    """Return (year, month) tuple for chronological expiration ordering."""
    month_code = symbol[2]
    year_val = int(symbol[3:])
    if year_val < 10:
        year = 2020 + year_val
    elif year_val < 100:
        year = 2000 + year_val
    else:
        year = year_val
    return (year, MONTH_MAP[month_code])


def extract_dbn_if_needed(zip_path: Path, raw_dir: Path) -> Path:
    """Extract .dbn.zst from the Databento zip archive if not already extracted."""
    raw_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        dbn_names = [n for n in zf.namelist() if n.endswith(".dbn.zst") or n.endswith(".dbn")]
        if not dbn_names:
            raise FileNotFoundError(f"No .dbn(.zst) file found inside {zip_path}")
        dbn_name = dbn_names[0]
        target = raw_dir / dbn_name
        if not target.exists():
            print(f"Extracting {dbn_name} -> {target} ...")
            zf.extract(dbn_name, raw_dir)
        return target


def build_continuous_es(dbn_path: Path, out_dir: Path) -> None:
    print(f"Loading DBN store: {dbn_path}")
    store = db.DBNStore.from_file(str(dbn_path))
    df = store.to_df()

    # 1. Keep only outright ES contracts (drop spreads like ESZ1-ESH2)
    total_rows = len(df)
    outright_mask = df["symbol"].str.match(OUTRIGHT_PATTERN)
    df = df.loc[outright_mask, ["open", "high", "low", "close", "volume", "symbol"]].copy()
    print(f"Filtered outrights: {len(df):,} / {total_rows:,} rows")

    # Ensure UTC DatetimeIndex sorted by (ts_event, symbol)
    df.index = pd.to_datetime(df.index, utc=True)
    df.index.name = "ts_event"
    df = df.sort_index()

    # 2. Compute CME Globex trading session date (18:00 ET starts the next trading day)
    ts_et = df.index.tz_convert("America/New_York")
    df["symbol"] = canonicalize_symbols(df["symbol"], ts_et)
    df["trade_date"] = (ts_et + pd.Timedelta(hours=6)).date

    # 3. Determine active front-month contract per trade_date (monotonic forward-only max volume)
    daily_vol = df.groupby(["trade_date", "symbol"])["volume"].sum().unstack(fill_value=0)
    sorted_syms = sorted(daily_vol.columns, key=contract_sort_key)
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

    # 4. Compute exact rollover spread (new_close - old_close) at the last common timestamp
    #    strictly before each rollover's trade_date starts.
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
            # Fallback: last available bar of old contract vs first available bar of new contract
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

    # 5. Select continuous 1-minute bars matching the active contract for each trade_date
    df["active_symbol"] = df["trade_date"].map(active_contract_by_date)
    cont = df.loc[df["symbol"] == df["active_symbol"]].copy()
    cont = cont.drop(columns=["active_symbol"])

    # Sanity check: unique timestamps
    if cont.index.has_duplicates:
        dup_count = cont.index.duplicated().sum()
        raise ValueError(f"Found {dup_count} duplicate timestamps in continuous series!")

    # 6. Compute cumulative additive back-adjustment (B-ADJ)
    #    Latest contract has adjustment = 0.0; earlier contracts get cumulative sum of subsequent spreads.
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

    # Build final schema optimized for TradingView-style charting (epoch seconds + OHLCV)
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
    parquet_path = out_dir / "es_1m_continuous.parquet"
    rollover_path = out_dir / "es_1m_rollovers.json"

    out_df.to_parquet(parquet_path, compression="zstd", index=True)

    meta = {
        "instrument": "ES1!",
        "description": "E-mini S&P 500 Futures Continuous 1m OHLCV (Volume-based monotonic rollover, Additive B-ADJ)",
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

    print(f"\nSaved continuous 1m data: {parquet_path} ({parquet_path.stat().st_size / 1e6:.2f} MB)")
    print(f"Saved rollover metadata : {rollover_path}")
    print(f"Total continuous 1m bars: {len(out_df):,}")
    print(f"Range (UTC)             : {out_df.index[0]} -> {out_df.index[-1]}")
    print(f"Contracts ({len(contract_order)})         : {contract_order[0]} .. {contract_order[-1]}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Preprocess Databento ES 1m futures into continuous series.")
    parser.add_argument(
        "--zip",
        type=Path,
        default=Path("GLBX-20261206-FBUP88U7YA.zip"),
        help="Path to Databento zip archive",
    )
    parser.add_argument(
        "--raw-dir",
        type=Path,
        default=Path("data/raw"),
        help="Directory for extracted raw .dbn.zst file",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("data/processed"),
        help="Output directory for processed continuous data",
    )
    args = parser.parse_args()

    dbn_path = extract_dbn_if_needed(args.zip, args.raw_dir)
    build_continuous_es(dbn_path, args.out_dir)


if __name__ == "__main__":
    main()
