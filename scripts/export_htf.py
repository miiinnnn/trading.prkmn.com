"""
Export higher-timeframe (1h and CME 1d) static binary files from nq_1m_continuous.parquet.
Uses the exact same 28-byte little-endian record format as chunk_XXX.bin:
  (<u4 time, <i4 open*100, <i4 high*100, <i4 low*100, <i4 close*100, <u4 volume, <i4 ema20*100)

Outputs:
  - public/data/htf_1h.bin  (~850 KB, used for 1h & 4h)
  - public/data/htf_1d.bin  (~37 KB, used for 1d, 1w, 1M)
"""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
OUT_DIR = ROOT_DIR / "public" / "data"

RECORD_DTYPE = np.dtype(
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
assert RECORD_DTYPE.itemsize == 28


def write_bin(path: Path, times: np.ndarray, opens: np.ndarray, highs: np.ndarray, lows: np.ndarray, closes: np.ndarray, vols: np.ndarray, emas: np.ndarray) -> None:
    rec = np.empty(len(times), dtype=RECORD_DTYPE)
    rec["time"] = times.astype(np.uint32)
    rec["open"] = np.rint(opens * 100.0).astype(np.int32)
    rec["high"] = np.rint(highs * 100.0).astype(np.int32)
    rec["low"] = np.rint(lows * 100.0).astype(np.int32)
    rec["close"] = np.rint(closes * 100.0).astype(np.int32)
    rec["volume"] = np.clip(vols, 0, 2**32 - 1).astype(np.uint32)
    rec["ema"] = np.rint(emas * 100.0).astype(np.int32)
    path.write_bytes(rec.tobytes())


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # 1) 1-hour bars (UTC hour buckets)
    hour_ts = (df["time"].to_numpy(dtype=np.int64) // 3600) * 3600
    g1h = df.groupby(hour_ts, sort=True).agg(
        open=("open", "first"),
        high=("high", "max"),
        low=("low", "min"),
        close=("close", "last"),
        volume=("volume", "sum"),
    )
    ema_1h = g1h["close"].ewm(span=20, adjust=False).mean().to_numpy(dtype=np.float64)
    p1h = OUT_DIR / "htf_1h.bin"
    write_bin(
        p1h,
        g1h.index.to_numpy(dtype=np.int64),
        g1h["open"].to_numpy(dtype=np.float64),
        g1h["high"].to_numpy(dtype=np.float64),
        g1h["low"].to_numpy(dtype=np.float64),
        g1h["close"].to_numpy(dtype=np.float64),
        g1h["volume"].to_numpy(dtype=np.int64),
        ema_1h,
    )
    print(f"Exported {len(g1h):,} 1h bars -> {p1h} ({p1h.stat().st_size / 1e3:.1f} KB)")

    # 2) CME daily bars (18:00 ET rollover, anchored to trade_date 00:00 UTC)
    ts_et = df.index.tz_convert("America/New_York")
    trade_dates = (ts_et + pd.Timedelta(hours=6)).strftime("%Y-%m-%d")
    g1d = df.groupby(trade_dates, sort=True).agg(
        open=("open", "first"),
        high=("high", "max"),
        low=("low", "min"),
        close=("close", "last"),
        volume=("volume", "sum"),
    )
    day_ts = pd.to_datetime(g1d.index, utc=True).as_unit("s").astype("int64").to_numpy(dtype=np.int64)
    ema_1d = g1d["close"].ewm(span=20, adjust=False).mean().to_numpy(dtype=np.float64)
    p1d = OUT_DIR / "htf_1d.bin"
    write_bin(
        p1d,
        day_ts,
        g1d["open"].to_numpy(dtype=np.float64),
        g1d["high"].to_numpy(dtype=np.float64),
        g1d["low"].to_numpy(dtype=np.float64),
        g1d["close"].to_numpy(dtype=np.float64),
        g1d["volume"].to_numpy(dtype=np.int64),
        ema_1d,
    )
    print(f"Exported {len(g1d):,} 1d bars -> {p1d} ({p1d.stat().st_size / 1e3:.1f} KB)")
    print(f"Done in {time.perf_counter() - t0:.2f}s")


if __name__ == "__main__":
    main()
