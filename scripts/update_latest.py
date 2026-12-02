"""
Incremental Databento NQ 1m Continuous Futures Updater.

Reads DATABENTO_API_KEY from environment or local `.env` file, fetches only
new `NQ.FUT` ohlcv-1m bars after the last timestamp in
`data/processed/nq_1m_continuous.parquet`, appends them with monotonic
volume-based rollover & additive B-ADJ continuity, and regenerates:
  - public/data/chunk_*.bin + manifest.json  (via export_static_chunks.py)
  - public/data/va_patterns.json             (via build_va_patterns.py)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import databento as db
import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
ROLLOVER_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_rollovers.json"
ENV_PATH = ROOT_DIR / ".env"

MONTH_MAP = {"H": 3, "M": 6, "U": 9, "Z": 12}
OUTRIGHT_PATTERN = r"^NQ[HMUZ]\d+$"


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


def contract_sort_key(symbol: str) -> tuple[int, int]:
    month_code = symbol[2]
    year_digit = int(symbol[3:])
    year = 2020 + year_digit if year_digit < 10 else 2000 + year_digit
    return (year, MONTH_MAP[month_code])


def update_from_databento() -> dict:
    api_key = load_api_key()
    if not PARQUET_PATH.exists():
        raise FileNotFoundError(f"Base parquet not found: {PARQUET_PATH}")

    existing = pd.read_parquet(PARQUET_PATH)
    existing.index = pd.to_datetime(existing.index, utc=True)
    last_ts = existing.index[-1]
    last_sym = str(existing["symbol"].iloc[-1])
    start_ts = last_ts + pd.Timedelta(minutes=1)
    client = db.Historical(api_key)

    # Query Databento for the exact latest available historical timestamp
    ds_range = client.metadata.get_dataset_range(dataset="GLBX.MDP3")
    avail_end = pd.Timestamp(ds_range["end"], tz="UTC") if pd.Timestamp(ds_range["end"]).tzinfo is None else pd.Timestamp(ds_range["end"]).tz_convert("UTC")
    end_ts = avail_end.floor("min")

    if start_ts >= end_ts:
        return {"added_bars": 0, "last_utc": last_ts.isoformat(), "message": "이미 최신 상태입니다."}

    print(f"Fetching GLBX.MDP3 NQ.FUT ohlcv-1m: {start_ts.isoformat()} -> {end_ts.isoformat()} ...")
    try:
        store = client.timeseries.get_range(
            dataset="GLBX.MDP3",
            schema="ohlcv-1m",
            symbols=["NQ.FUT"],
            stype_in="parent",
            start=start_ts.isoformat(),
            end=end_ts.isoformat(),
        )
    except Exception as exc:
        raise RuntimeError(f"Databento API 요청 실패: {exc}") from exc

    new_df = store.to_df()
    if new_df.empty:
        return {"added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 새 데이터가 없습니다."}

    outright_mask = new_df["symbol"].str.match(OUTRIGHT_PATTERN)
    new_df = new_df.loc[outright_mask, ["open", "high", "low", "close", "volume", "symbol"]].copy()
    new_df.index = pd.to_datetime(new_df.index, utc=True)
    new_df.index.name = "ts_event"
    new_df = new_df.sort_index()
    new_df = new_df[new_df.index > last_ts]

    if new_df.empty:
        return {"added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 새 1분봉이 없습니다."}

    # Determine active front-month per CME trading day (monotonic forward-only from last_sym)
    ts_et = new_df.index.tz_convert("America/New_York")
    new_df["trade_date"] = (ts_et + pd.Timedelta(hours=6)).date

    daily_vol = new_df.groupby(["trade_date", "symbol"])["volume"].sum().unstack(fill_value=0)
    all_syms = sorted(set(daily_vol.columns) | {last_sym}, key=contract_sort_key)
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
            # Compute spread at last common timestamp before rollover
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
        return {"added_bars": 0, "last_utc": last_ts.isoformat(), "message": "추가할 주력월물 봉이 없습니다."}

    # If new rollovers occurred, shift all prior bars (existing + earlier new contracts) upward by cumulative spread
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
    merged.to_parquet(PARQUET_PATH, compression="zstd", index=True)
    print(f"Appended {len(append_df):,} new 1m bars -> total {len(merged):,} bars (end: {merged.index[-1]})")

    # Regenerate static 1m chunks, HTF binary files, & VA pattern index
    subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "export_static_chunks.py")], check=True)
    subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "export_htf.py")], check=True)
    subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "build_va_patterns.py")], check=True)

    return {
        "added_bars": int(len(append_df)),
        "total_bars": int(len(merged)),
        "last_utc": merged.index[-1].isoformat(),
        "new_rollovers": new_rolls,
        "message": f"{len(append_df):,}개 1분봉 업데이트 완료",
    }


def main() -> None:
    result = update_from_databento()
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
