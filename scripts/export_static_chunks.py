"""
Export continuous ES 1m Parquet data into lightweight static binary chunks
for 100% static deployment on Vercel (no backend server required).

Binary format per bar (28 bytes, little-endian):
  - uint32 time      (Unix epoch seconds)
  - int32  open      (price * 100, exact lossless for 0.25 tick)
  - int32  high      (price * 100)
  - int32  low       (price * 100)
  - int32  close     (price * 100)
  - uint32 volume    (contracts)
  - int32  ema_1h_20 (smooth 1h 20 EMA * 100)

Outputs:
  - public/data/chunk_000.bin ... chunk_NNN.bin  (~840 KB each, 30,000 bars/chunk)
  - public/data/manifest.json
"""

from __future__ import annotations

import json
import shutil
import time
from pathlib import Path

import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "es_1m_continuous.parquet"
OUT_DIR = ROOT_DIR / "public" / "data"
CHUNK_BARS = 30_000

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


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    n = len(df)
    print(f"Loaded {n:,} bars. Computing smooth 1h 20 EMA ...")

    ema = compute_mtf_1h_ema20(df.index, df["close"])

    records = np.empty(n, dtype=RECORD_DTYPE)
    records["time"] = df["time"].to_numpy(dtype=np.uint32)
    records["open"] = np.rint(df["open"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["high"] = np.rint(df["high"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["low"] = np.rint(df["low"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["close"] = np.rint(df["close"].to_numpy(dtype=np.float64) * 100.0).astype(np.int32)
    records["volume"] = np.clip(df["volume"].to_numpy(dtype=np.int64), 0, 2**32 - 1).astype(np.uint32)
    records["ema"] = np.rint(ema * 100.0).astype(np.int32)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old_chunk in OUT_DIR.glob("chunk_*.bin"):
        old_chunk.unlink()

    chunks_meta: list[dict] = []
    total_bytes = 0
    chunk_idx = 0

    for start in range(0, n, CHUNK_BARS):
        end = min(n, start + CHUNK_BARS)
        sl = records[start:end]
        fname = f"chunk_{chunk_idx:03d}.bin"
        fpath = OUT_DIR / fname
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

    # Extract contiguous adj_offset segments (one per contract rollover, ~21 items)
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
        "stride": RECORD_DTYPE.itemsize,
        "scale": 100,
        "total_bars": int(n),
        "start_time": int(records["time"][0]),
        "end_time": int(records["time"][-1]),
        "last_symbol": str(df["symbol"].iloc[-1]) if n > 0 and "symbol" in df.columns else "",
        "adj_segments": adj_segments,
        "chunks": chunks_meta,
    }
    manifest_path = OUT_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")

    elapsed = time.perf_counter() - t0
    print(f"Exported {len(chunks_meta)} chunks to {OUT_DIR}")
    print(f"Total size: {total_bytes / 1e6:.2f} MB (avg {total_bytes / len(chunks_meta) / 1e3:.1f} KB/chunk)")
    print(f"Done in {elapsed:.2f}s")


if __name__ == "__main__":
    main()
