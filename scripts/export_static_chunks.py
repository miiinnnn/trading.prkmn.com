"""
Export continuous NQ & ES 1m Parquet data into lightweight static binary chunks
for 100% static deployment on Vercel (`public/data/<sym>/`).

Binary format per bar (28 bytes, little-endian):
  - uint32 time      (Unix epoch seconds)
  - int32  open      (price * 100, exact lossless for 0.25 tick)
  - int32  high      (price * 100)
  - int32  low       (price * 100)
  - int32  close     (price * 100)
  - uint32 volume    (contracts)
  - int32  ema_1h_20 (smooth 1h 20 EMA * 100)

Outputs per symbol (`nq`, `es`):
  - public/data/<sym>/chunk_000.bin ... chunk_NNN.bin  (~840 KB each, 30,000 bars/chunk)
  - public/data/<sym>/manifest.json
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PROCESSED_DIR = ROOT_DIR / "data" / "processed"
PUBLIC_DATA_DIR = ROOT_DIR / "public" / "data"
CHUNK_BARS = 30_000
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


def compute_mtf_1h_ema20(index_utc: pd.DatetimeIndex, close_series: pd.Series) -> np.ndarray:
    """Compute smooth 1h 20 EMA anchored at each 1h bar end and interpolated across 1m bars."""
    hour_bucket = index_utc.floor("h")
    h1_close = close_series.groupby(hour_bucket).last()
    h1_ema = h1_close.ewm(span=20, adjust=False).mean()

    is_bucket_end = hour_bucket != pd.Series(hour_bucket).shift(-1).to_numpy()
    anchored = pd.Series(np.nan, index=index_utc, dtype=np.float64)
    anchored.iloc[is_bucket_end] = hour_bucket[is_bucket_end].map(h1_ema).to_numpy(dtype=np.float64)
    smooth_ema = anchored.interpolate(method="linear").bfill().ffill()
    return smooth_ema.to_numpy(dtype=np.float64)


def export_symbol_chunks(symbol: str) -> None:
    sym_up = symbol.upper()
    sym_low = sym_up.lower()
    parquet_path = PROCESSED_DIR / f"{sym_low}_1m_continuous.parquet"
    if not parquet_path.exists():
        print(f"[{sym_up}] Skipping chunk export: {parquet_path} not found")
        return

    out_dir = PUBLIC_DATA_DIR / sym_low
    t0 = time.perf_counter()
    print(f"[{sym_up}] Loading {parquet_path} ...")
    df = pd.read_parquet(parquet_path)
    n = len(df)
    print(f"[{sym_up}] Loaded {n:,} bars. Computing smooth 1h 20 EMA ...")

    ema = compute_mtf_1h_ema20(df.index, df["close"])

    records = np.empty(n, dtype=RECORD_DTYPE)
    records["time"] = df["time"].to_numpy(dtype=np.uint32)
    records["open"] = np.rint(df["open"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["high"] = np.rint(df["high"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["low"] = np.rint(df["low"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["close"] = np.rint(df["close"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["volume"] = np.clip(df["volume"].to_numpy(dtype=np.int64), 0, 2**32 - 1).astype(np.uint32)
    records["ema"] = np.rint(ema * 100.0).astype(np.int32)

    out_dir.mkdir(parents=True, exist_ok=True)
    for old_chunk in out_dir.glob("chunk_*.bin"):
        old_chunk.unlink()

    chunks_meta: list[dict] = []
    total_bytes = 0
    chunk_idx = 0

    for start in range(0, n, CHUNK_BARS):
        end = min(n, start + CHUNK_BARS)
        sl = records[start:end]
        fname = f"chunk_{chunk_idx:03d}.bin"
        fpath = out_dir / fname
        sl.tofile(fpath)
        fsize = fpath.stat().st_size
        total_bytes += fsize
        chunks_meta.append(
            {
                "file": fname,
                "count": int(end - start),
                "start": int(sl["time"][0]),
                "end": int(sl["time"][-1]),
                "bytes": int(fsize),
            }
        )
        chunk_idx += 1

    offsets = df["adj_offset"].to_numpy(dtype=np.float64)
    times_arr = records["time"]
    adj_segments: list[dict] = []
    if n > 0:
        cur_off = float(offsets[0])
        adj_segments.append({"start": int(times_arr[0]), "offset": round(cur_off, 2)})
        for i in range(1, n):
            off = float(offsets[i])
            if off != cur_off:
                cur_off = off
                adj_segments.append({"start": int(times_arr[i]), "offset": round(cur_off, 2)})

    manifest = {
        "version": 1,
        "symbol": sym_up,
        "stride": RECORD_DTYPE.itemsize,
        "scale": 100,
        "total_bars": int(n),
        "start_time": int(records["time"][0]),
        "end_time": int(records["time"][-1]),
        "last_symbol": str(df["symbol"].iloc[-1]) if n > 0 and "symbol" in df.columns else "",
        "adj_segments": adj_segments,
        "chunks": chunks_meta,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")

    elapsed = time.perf_counter() - t0
    print(f"[{sym_up}] Exported {len(chunks_meta)} chunks to {out_dir} ({total_bytes / 1e6:.2f} MB) in {elapsed:.2f}s")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export static 1m binary chunks for NQ / ES.")
    parser.add_argument("--symbol", default="ALL", help="NQ, ES, or ALL")
    args = parser.parse_args()

    target = args.symbol.upper()
    syms = SUPPORTED_SYMBOLS if target == "ALL" else (target,)
    for s in syms:
        export_symbol_chunks(s)


if __name__ == "__main__":
    main()
