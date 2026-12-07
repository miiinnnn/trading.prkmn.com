"""
Export higher-timeframe (1h and CME 1d) static binary files for NQ & ES.
Uses the exact same 28-byte little-endian record format as chunk_XXX.bin:
  (<u4 time, <i4 open*100, <i4 high*100, <i4 low*100, <i4 close*100, <u4 volume, <i4 ema20*100)

Outputs per symbol (`nq`, `es`):
  - public/data/<sym>/htf_1h.bin  (used for 1h & 4h)
  - public/data/<sym>/htf_1d.bin  (used for 1d, 1w, 1M)
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PROCESSED_DIR = ROOT_DIR / "data" / "processed"
PUBLIC_DATA_DIR = ROOT_DIR / "public" / "data"
SUPPORTED_SYMBOLS = ("NQ", "ES")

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


def write_bin(
    path: Path,
    times: np.ndarray,
    opens: np.ndarray,
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    vols: np.ndarray,
    emas: np.ndarray,
) -> None:
    rec = np.empty(len(times), dtype=RECORD_DTYPE)
    rec["time"] = times.astype(np.uint32)
    rec["open"] = np.rint(opens * 100.0).astype(np.int32)
    rec["high"] = np.rint(highs * 100.0).astype(np.int32)
    rec["low"] = np.rint(lows * 100.0).astype(np.int32)
    rec["close"] = np.rint(closes * 100.0).astype(np.int32)
    rec["volume"] = np.clip(vols, 0, 2**32 - 1).astype(np.uint32)
    rec["ema"] = np.rint(emas * 100.0).astype(np.int32)
    path.write_bytes(rec.tobytes())


def export_symbol_htf(symbol: str) -> None:
    sym_up = symbol.upper()
    sym_low = sym_up.lower()
    parquet_path = PROCESSED_DIR / f"{sym_low}_1m_continuous.parquet"
    if not parquet_path.exists():
        print(f"[{sym_up}] Skipping HTF export: {parquet_path} not found")
        return

    out_dir = PUBLIC_DATA_DIR / sym_low
    t0 = time.perf_counter()
    print(f"[{sym_up}] Loading {parquet_path} ...")
    df = pd.read_parquet(parquet_path)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1) 1-hour bars (UTC hour buckets)
    hour_ts = (df["time"].to_numpy(dtype=np.int64) // 3600) * 3600
    g1h = df.groupby(hour_ts, sort=True).agg(
        open=("open", "first"),
        high=("high", "max"),
        low=("low", "min"),
        close=("close", "last"),
        volume=("volume", "sum"),
    )
    ema1h = g1h["close"].ewm(span=20, adjust=False).mean().to_numpy(dtype=np.float64)
    p1h = out_dir / "htf_1h.bin"
    write_bin(
        p1h,
        g1h.index.to_numpy(dtype=np.int64),
        g1h["open"].to_numpy(dtype=np.float64),
        g1h["high"].to_numpy(dtype=np.float64),
        g1h["low"].to_numpy(dtype=np.float64),
        g1h["close"].to_numpy(dtype=np.float64),
        g1h["volume"].to_numpy(dtype=np.int64),
        ema1h,
    )

    # 2) CME 1-day session bars (18:00 ET rollover -> trading date midnight UTC timestamp)
    ts_et = df.index.tz_convert("America/New_York")
    trade_dates = (ts_et + pd.Timedelta(hours=6)).normalize().tz_localize(None)
    day_epoch = (trade_dates.astype("int64") // 10**9).to_numpy(dtype=np.int64)

    g1d = df.groupby(day_epoch, sort=True).agg(
        open=("open", "first"),
        high=("high", "max"),
        low=("low", "min"),
        close=("close", "last"),
        volume=("volume", "sum"),
    )
    ema1d = g1d["close"].ewm(span=20, adjust=False).mean().to_numpy(dtype=np.float64)
    p1d = out_dir / "htf_1d.bin"
    write_bin(
        p1d,
        g1d.index.to_numpy(dtype=np.int64),
        g1d["open"].to_numpy(dtype=np.float64),
        g1d["high"].to_numpy(dtype=np.float64),
        g1d["low"].to_numpy(dtype=np.float64),
        g1d["close"].to_numpy(dtype=np.float64),
        g1d["volume"].to_numpy(dtype=np.int64),
        ema1d,
    )

    print(
        f"[{sym_up}] Exported {len(g1h):,} 1h bars ({p1h.stat().st_size / 1024:.1f} KB) & "
        f"{len(g1d):,} 1d bars ({p1d.stat().st_size / 1024:.1f} KB) in {time.perf_counter() - t0:.2f}s"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Export HTF 1h & 1d binary files for NQ / ES.")
    parser.add_argument("--symbol", default="ALL", help="NQ, ES, or ALL")
    args = parser.parse_args()

    target = args.symbol.upper()
    syms = SUPPORTED_SYMBOLS if target == "ALL" else (target,)
    for s in syms:
        export_symbol_htf(s)


if __name__ == "__main__":
    main()
