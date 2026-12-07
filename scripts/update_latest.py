"""
Incremental Databento Multi-Symbol (NQ & ES) 1m Continuous Futures Updater.

Reads DATABENTO_API_KEY from environment or local `.env` file, fetches only
new `<SYM>.FUT` ohlcv-1m bars after the last timestamp in
`data/processed/<sym>_1m_continuous.parquet` (rebuilding from static chunks on CI
if parquet is absent), appends them with monotonic volume-based rollover &
additive B-ADJ continuity, and regenerates:
  - public/data/<sym>/chunk_*.bin + manifest.json  (via export_static_chunks.py)
  - public/data/<sym>/htf_1h.bin, htf_1d.bin       (via export_htf.py)
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import subprocess
import sys
from pathlib import Path

import databento as db
import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PROCESSED_DIR = ROOT_DIR / "data" / "processed"
PUBLIC_DATA_DIR = ROOT_DIR / "public" / "data"
ENV_PATH = ROOT_DIR / ".env"

MONTH_MAP = {"H": 3, "M": 6, "U": 9, "Z": 12}
SUPPORTED_SYMBOLS = ("NQ", "ES")


def load_api_key() -> str:
    key = os.environ.get("DATABENTO_API_KEY", "").strip()
    if key:
        return key
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == "DATABENTO_API_KEY":
                return v.strip().strip('"').strip("'")
    raise RuntimeError(
        "DATABENTO_API_KEY가 설정되지 않았습니다. 프로젝트 루트에 .env 파일을 만들고 "
        "DATABENTO_API_KEY=db-... 를 입력하거나 환경변수로 설정해주세요."
    )


def canonicalize_symbols(symbols: pd.Series, ts_et: pd.DatetimeIndex, root_sym: str) -> pd.Series:
    plen = len(root_sym)
    month_code = symbols.str[plen]
    year_num = symbols.str[plen + 1 :].astype(np.int32).to_numpy()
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


def rebuild_parquet_from_chunks(root_sym: str) -> pd.DataFrame:
    """Reconstruct base continuous parquet from static public/data/<sym>/chunk_*.bin + manifest.json (for CI runners)."""
    record_dtype = np.dtype(
        [
            ("time", "<u4"),
            ("open", "<i4"),
            ("high", "<i4"),
            ("low", "<i4"),
            ("close", "<i4"),
            ("volume", "<u4"),
            ("ema", "<i4"),
        ]
    )

    sym_low = root_sym.lower()
    parquet_path = PROCESSED_DIR / f"{sym_low}_1m_continuous.parquet"
    data_dir = PUBLIC_DATA_DIR / sym_low
    manifest_path = data_dir / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"Neither {parquet_path} nor {manifest_path} found for {root_sym}.")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    parts = [np.fromfile(data_dir / c["file"], dtype=record_dtype) for c in manifest["chunks"]]
    rec = np.concatenate(parts)
    times = rec["time"].astype(np.int64)
    scale = float(manifest.get("scale", 100))

    opens = rec["open"].astype(np.float64) / scale
    highs = rec["high"].astype(np.float64) / scale
    lows = rec["low"].astype(np.float64) / scale
    closes = rec["close"].astype(np.float64) / scale
    vols = rec["volume"].astype(np.int64)

    segs = manifest.get("adj_segments", [])
    offsets = np.zeros(len(times), dtype=np.float64)
    if segs:
        seg_starts = np.array([int(s["start"]) for s in segs], dtype=np.int64)
        seg_vals = np.array([float(s["offset"]) for s in segs], dtype=np.float64)
        idx = np.clip(np.searchsorted(seg_starts, times, side="right") - 1, 0, len(seg_vals) - 1)
        offsets = seg_vals[idx]

    last_sym = str(manifest.get("last_symbol") or "").strip()
    if not last_sym:
        last_dt = pd.to_datetime(int(times[-1]), unit="s", utc=True)
        q_code = {1: "H", 2: "H", 3: "H", 4: "M", 5: "M", 6: "M", 7: "U", 8: "U", 9: "U", 10: "Z", 11: "Z", 12: "Z"}[last_dt.month]
        last_sym = f"{root_sym}{q_code}{last_dt.year}"

    idx_utc = pd.to_datetime(times, unit="s", utc=True)
    idx_utc.name = "ts_event"
    df = pd.DataFrame(
        {
            "time": times,
            "open": opens,
            "high": highs,
            "low": lows,
            "close": closes,
            "raw_open": np.round(opens - offsets, 2),
            "raw_high": np.round(highs - offsets, 2),
            "raw_low": np.round(lows - offsets, 2),
            "raw_close": np.round(closes - offsets, 2),
            "volume": vols,
            "symbol": last_sym,
            "adj_offset": np.round(offsets, 2),
        },
        index=idx_utc,
    )
    parquet_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(parquet_path, compression="zstd", index=True)
    print(f"[{root_sym}] Rebuilt base parquet from {len(parts)} static chunks: {len(df):,} bars (last_sym={last_sym})")
    return df


def update_single_symbol(client: db.Historical, end_ts: pd.Timestamp, root_sym: str) -> dict:
    root_sym = root_sym.upper()
    sym_low = root_sym.lower()
    parquet_path = PROCESSED_DIR / f"{sym_low}_1m_continuous.parquet"
    outright_pattern = rf"^{root_sym}[HMUZ]\d+$"
    sort_key = make_contract_sort_key(root_sym)

    if parquet_path.exists():
        existing = pd.read_parquet(parquet_path)
    else:
        existing = rebuild_parquet_from_chunks(root_sym)

    existing.index = pd.to_datetime(existing.index, utc=True)
    last_ts = existing.index[-1]
    last_sym = str(existing["symbol"].iloc[-1])
    start_ts = last_ts + pd.Timedelta(minutes=1)

    if start_ts >= end_ts:
        return {"symbol": root_sym, "added_bars": 0, "last_utc": last_ts.isoformat(), "message": "이미 최신 상태입니다."}

    print(f"[{root_sym}] Fetching GLBX.MDP3 {root_sym}.FUT ohlcv-1m: {start_ts.isoformat()} -> {end_ts.isoformat()} ...")
    try:
        store = client.timeseries.get_range(
            dataset="GLBX.MDP3",
            schema="ohlcv-1m",
            symbols=[f"{root_sym}.FUT"],
            stype_in="parent",
            start=start_ts.isoformat(),
            end=end_ts.isoformat(),
        )
    except Exception as exc:
        raise RuntimeError(f"[{root_sym}] Databento API 요청 실패: {exc}") from exc

    new_df = store.to_df()
    if new_df.empty:
        return {"symbol": root_sym, "added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 새 데이터가 없습니다."}

    outright_mask = new_df["symbol"].str.match(outright_pattern)
    new_df = new_df.loc[outright_mask, ["open", "high", "low", "close", "volume", "symbol"]].copy()
    new_df.index = pd.to_datetime(new_df.index, utc=True)
    new_df["symbol"] = canonicalize_symbols(new_df["symbol"], new_df.index.tz_convert("America/New_York"), root_sym)
    new_df.index.name = "ts_event"
    new_df = new_df.sort_index()
    new_df = new_df[new_df.index > last_ts]

    if new_df.empty:
        return {"symbol": root_sym, "added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 새 1분봉이 없습니다."}

    ts_et = new_df.index.tz_convert("America/New_York")
    new_df["trade_date"] = (ts_et + pd.Timedelta(hours=6)).date

    daily_vol = new_df.groupby(["trade_date", "symbol"])["volume"].sum().unstack(fill_value=0)
    all_syms = sorted(set(daily_vol.columns) | {last_sym}, key=sort_key)
    for s in all_syms:
        if s not in daily_vol.columns:
            daily_vol[s] = 0
    daily_vol = daily_vol[all_syms]

    active_by_date: dict = {}
    new_rolls: list[dict] = []
    cur_sym = last_sym

    for dt, row in daily_vol.iterrows():
        cur_idx = all_syms.index(cur_sym)
        candidates = row.iloc[cur_idx:]
        best_sym = str(candidates.idxmax())
        if best_sym != cur_sym and row[best_sym] > row[cur_sym]:
            pre = new_df[new_df["trade_date"] < dt]
            old_s = pre.loc[pre["symbol"] == cur_sym, "close"]
            new_s = pre.loc[pre["symbol"] == best_sym, "close"]
            common_ts = old_s.index.intersection(new_s.index)
            if len(common_ts) > 0:
                ref_ts = common_ts.max()
                spread = round(float(new_s.loc[ref_ts] - old_s.loc[ref_ts]), 4)
            else:
                old_px = float(old_s.iloc[-1]) if len(old_s) else float(existing["raw_close"].iloc[-1])
                post_new = new_df[(new_df["trade_date"] >= dt) & (new_df["symbol"] == best_sym)]["open"]
                spread = round(float(post_new.iloc[0] - old_px), 4)
            new_rolls.append({"trade_date": str(dt), "from_symbol": cur_sym, "to_symbol": best_sym, "spread": spread})
            cur_sym = best_sym
        active_by_date[dt] = cur_sym

    new_df["active_symbol"] = new_df["trade_date"].map(active_by_date)
    cont_new = new_df.loc[new_df["symbol"] == new_df["active_symbol"]].copy()

    if cont_new.empty:
        return {"symbol": root_sym, "added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 주력월물 봉이 없습니다."}

    total_new_spread = sum(r["spread"] for r in new_rolls)
    if total_new_spread != 0.0:
        for col in ("open", "high", "low", "close", "adj_offset"):
            existing[col] = (existing[col] + total_new_spread).round(2)

    contract_order = [last_sym] + [r["to_symbol"] for r in new_rolls]
    spread_after = {r["from_symbol"]: r["spread"] for r in new_rolls}
    cum_adj: dict[str, float] = {}
    running = 0.0
    for sym in reversed(contract_order):
        running += spread_after.get(sym, 0.0)
        cum_adj[sym] = round(running, 4)

    adj_series = cont_new["symbol"].map(cum_adj).fillna(0.0).astype(np.float64)
    append_df = pd.DataFrame(
        {
            "time": (cont_new.index.astype("int64") // 10**9).astype(np.int64),
            "open": (cont_new["open"] + adj_series).round(2),
            "high": (cont_new["high"] + adj_series).round(2),
            "low": (cont_new["low"] + adj_series).round(2),
            "close": (cont_new["close"] + adj_series).round(2),
            "raw_open": cont_new["open"].round(2),
            "raw_high": cont_new["high"].round(2),
            "raw_low": cont_new["low"].round(2),
            "raw_close": cont_new["close"].round(2),
            "volume": cont_new["volume"].astype(np.int64),
            "symbol": cont_new["symbol"].astype(str),
            "adj_offset": adj_series.round(2),
        },
        index=cont_new.index,
    )

    merged = pd.concat([existing, append_df])
    merged = merged[~merged.index.duplicated(keep="last")].sort_index()
    merged.to_parquet(parquet_path, compression="zstd", index=True)
    total_bars = int(len(merged))
    end_iso = merged.index[-1].isoformat()
    added_cnt = int(len(append_df))
    print(f"[{root_sym}] Appended {added_cnt:,} new 1m bars -> total {total_bars:,} bars (end: {end_iso})")

    del existing, merged, new_df, cont_new, append_df
    gc.collect()

    subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "export_static_chunks.py"), "--symbol", root_sym], check=True)
    subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "export_htf.py"), "--symbol", root_sym], check=True)

    return {
        "symbol": root_sym,
        "added_bars": added_cnt,
        "total_bars": total_bars,
        "last_utc": end_iso,
        "new_rollovers": new_rolls,
        "message": f"{root_sym} {added_cnt:,}개 1분봉 업데이트 완료",
    }


def update_from_databento(target_symbol: str = "ALL") -> dict:
    api_key = load_api_key()
    client = db.Historical(api_key)

    ds_range = client.metadata.get_dataset_range(dataset="GLBX.MDP3")
    raw_end = ds_range.get("schema", {}).get("ohlcv-1m", {}).get("end") or ds_range["end"]
    avail_end = pd.Timestamp(raw_end, tz="UTC") if pd.Timestamp(raw_end).tzinfo is None else pd.Timestamp(raw_end).tz_convert("UTC")
    end_ts = avail_end.floor("min")

    t_up = target_symbol.upper()
    syms = SUPPORTED_SYMBOLS if t_up == "ALL" else (t_up,)
    results = {}
    for sym in syms:
        results[sym] = update_single_symbol(client, end_ts, sym)
        gc.collect()
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Incremental Databento NQ & ES 1m updater.")
    parser.add_argument("--symbol", default="ALL", help="NQ, ES, or ALL")
    args = parser.parse_args()

    result = update_from_databento(args.symbol)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
