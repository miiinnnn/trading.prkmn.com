"""
Build 3-axis Daily Pattern Similarity Index for static Vercel deployment.

For each fully completed CME daily session (18:00 ET -> 17:00 ET, >= 1,000 1m bars),
extracts 3 normalized feature vectors + next-day outcome path:
  1. priceZ  [276] : 5-minute resampled close curve (23h = 276 bins), Z-score & L2 normalized
  2. emaRel  [276] : 5-minute (close - 1h_20EMA) / day_range trajectory, L2 normalized
  3. svpDist  [50] : 50-bin daily Volume Profile distribution (low -> high), L2 normalized
  4. nextPath [24] : Next session's hourly % return path relative to current day close (0h..23h)

Outputs:
  - public/data/daily_index.json   (date metadata, POC/VAH/VAL rel, next-day stats, chunk indices)
  - public/data/daily_vectors.bin  (float32 packed matrix: N_days x 626 floats, ~3.1 MB)
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
MANIFEST_PATH = ROOT_DIR / "public" / "data" / "manifest.json"
OUT_DIR = ROOT_DIR / "public" / "data"

PRICE_BINS = 276  # 23 hours * 12 (5-minute intervals)
EMA_BINS = 276
SVP_BINS = 50
NEXT_PATH_BINS = 24  # 0h (0%) .. 23h
STRIDE_FLOATS = PRICE_BINS + EMA_BINS + SVP_BINS + NEXT_PATH_BINS  # 626
MIN_SESSION_BARS = 1000


def compute_mtf_1h_ema20(index_utc: pd.DatetimeIndex, close_series: pd.Series) -> np.ndarray:
    hour_bucket = index_utc.floor("h")
    h1_close = close_series.groupby(hour_bucket).last()
    h1_ema = h1_close.ewm(span=20, adjust=False).mean()

    is_bucket_end = hour_bucket != pd.Series(hour_bucket).shift(-1).to_numpy()
    anchored = pd.Series(np.nan, index=index_utc, dtype=np.float64)
    anchored.iloc[is_bucket_end] = hour_bucket[is_bucket_end].map(h1_ema).to_numpy(dtype=np.float64)
    smooth_ema = anchored.interpolate(method="linear").bfill().ffill()
    return smooth_ema.to_numpy(dtype=np.float64)


def compute_svp_50(lows: np.ndarray, highs: np.ndarray, vols: np.ndarray, min_p: float, max_p: float):
    """Compute 50-bin volume distribution + relative POC, VAH, VAL in [0, 1]."""
    bins = np.zeros(SVP_BINS, dtype=np.float64)
    span_day = max_p - min_p
    if span_day <= 0:
        return bins, 0.5, 0.85, 0.15

    row_h = span_day / SVP_BINS
    for lo, hi, v in zip(lows, highs, vols):
        if v <= 0:
            continue
        if hi <= lo:
            r = int((lo - min_p) / row_h)
            r = max(0, min(SVP_BINS - 1, r))
            bins[r] += v
        else:
            r0 = max(0, min(SVP_BINS - 1, int((lo - min_p) / row_h)))
            r1 = max(0, min(SVP_BINS - 1, int((hi - min_p) / row_h)))
            if r0 == r1:
                bins[r0] += v
            else:
                bar_span = hi - lo
                for r in range(r0, r1 + 1):
                    b_lo = min_p + r * row_h
                    b_hi = b_lo + row_h
                    ov = min(hi, b_hi) - max(lo, b_lo)
                    if ov > 0:
                        bins[r] += v * (ov / bar_span)

    tot = bins.sum()
    if tot <= 0:
        return bins, 0.5, 0.85, 0.15

    poc_idx = int(np.argmax(bins))
    target = tot * 0.70
    va_lo = poc_idx
    va_hi = poc_idx
    acc = bins[poc_idx]

    while acc < target and (va_lo > 0 or va_hi < SVP_BINS - 1):
        up1 = bins[va_hi + 1] if va_hi + 1 < SVP_BINS else 0.0
        up2 = bins[va_hi + 2] if va_hi + 2 < SVP_BINS else 0.0
        dn1 = bins[va_lo - 1] if va_lo - 1 >= 0 else 0.0
        dn2 = bins[va_lo - 2] if va_lo - 2 >= 0 else 0.0
        can_up = va_hi < SVP_BINS - 1
        can_dn = va_lo > 0
        if can_up and (not can_dn or (up1 + up2) >= (dn1 + dn2)):
            if va_hi + 1 < SVP_BINS:
                va_hi += 1
                acc += bins[va_hi]
            if acc < target and va_hi + 1 < SVP_BINS:
                va_hi += 1
                acc += bins[va_hi]
        elif can_dn:
            if va_lo - 1 >= 0:
                va_lo -= 1
                acc += bins[va_lo]
            if acc < target and va_lo - 1 >= 0:
                va_lo -= 1
                acc += bins[va_lo]
        else:
            break

    poc_rel = (poc_idx + 0.5) / SVP_BINS
    vah_rel = (va_hi + 1.0) / SVP_BINS
    val_rel = va_lo / SVP_BINS

    norm = np.linalg.norm(bins)
    if norm > 0:
        bins = bins / norm
    return bins, poc_rel, vah_rel, val_rel


def fill_1d(arr: np.ndarray) -> np.ndarray:
    """Forward-fill then back-fill NaNs in a 1D array."""
    s = pd.Series(arr)
    return s.ffill().bfill().to_numpy(dtype=np.float64)


def l2_normalize(v: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(v))
    return v / norm if norm > 1e-12 else np.zeros_like(v)


def find_chunk_idx(chunks: list[dict], ts: int) -> int:
    for i, c in enumerate(chunks):
        if c["start"] <= ts <= c["end"]:
            return i
    return max(0, len(chunks) - 1)


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    chunks = manifest["chunks"]

    print("Computing smooth 1h 20 EMA ...")
    df["ema"] = compute_mtf_1h_ema20(df.index, df["close"])

    # CME Globex trading day (18:00 ET rolls over to next day)
    ts_et = df.index.tz_convert("America/New_York")
    shifted = ts_et + pd.Timedelta(hours=6)
    df["trade_date"] = shifted.strftime("%Y-%m-%d")
    # Minute offset from 18:00 ET session start (0 .. 1379)
    df["sess_min"] = shifted.hour * 60 + shifted.minute

    print("Extracting daily 3-axis fingerprints ...")
    raw_days: list[dict] = []

    for trade_date, grp in df.groupby("trade_date", sort=True):
        count = len(grp)
        if count < MIN_SESSION_BARS:
            continue

        times = grp["time"].to_numpy(dtype=np.int64)
        opens = grp["open"].to_numpy(dtype=np.float64)
        highs = grp["high"].to_numpy(dtype=np.float64)
        lows = grp["low"].to_numpy(dtype=np.float64)
        closes = grp["close"].to_numpy(dtype=np.float64)
        vols = grp["volume"].to_numpy(dtype=np.float64)
        emas = grp["ema"].to_numpy(dtype=np.float64)
        smins = grp["sess_min"].to_numpy(dtype=np.int64)

        day_open = float(opens[0])
        day_close = float(closes[-1])
        day_high = float(highs.max())
        day_low = float(lows.min())
        day_range = day_high - day_low
        if day_range <= 0 or day_open <= 0:
            continue

        # 5-minute buckets (0..275)
        b5 = np.clip(smins // 5, 0, PRICE_BINS - 1)
        p_bins = np.full(PRICE_BINS, np.nan, dtype=np.float64)
        e_bins = np.full(EMA_BINS, np.nan, dtype=np.float64)
        # Last bar in each 5-min bucket
        for idx in range(count):
            b = b5[idx]
            p_bins[b] = closes[idx]
            e_bins[b] = (closes[idx] - emas[idx]) / day_range

        p_bins = fill_1d(p_bins)
        e_bins = np.clip(fill_1d(e_bins), -2.5, 2.5)

        # 1. Price Z-score + L2 unit vector
        p_std = float(np.std(p_bins))
        p_z = (p_bins - float(np.mean(p_bins))) / p_std if p_std > 1e-9 else np.zeros(PRICE_BINS)
        p_vec = l2_normalize(p_z)

        # 2. EMA relative trajectory L2 unit vector
        e_vec = l2_normalize(e_bins)

        # 3. 50-bin SVP distribution + POC/VAH/VAL relative positions
        svp_vec, poc_rel, vah_rel, val_rel = compute_svp_50(lows, highs, vols, day_low, day_high)

        # Hourly closes (0..22) for next-day ghost path reconstruction
        h_bins = np.full(23, np.nan, dtype=np.float64)
        bh = np.clip(smins // 60, 0, 22)
        for idx in range(count):
            h_bins[bh[idx]] = closes[idx]
        h_bins = fill_1d(h_bins)

        raw_days.append(
            {
                "date": str(trade_date),
                "start_ts": int(times[0]),
                "end_ts": int(times[-1]),
                "bars": int(count),
                "open": round(day_open, 2),
                "high": round(day_high, 2),
                "low": round(day_low, 2),
                "close": round(day_close, 2),
                "ret_pct": round((day_close - day_open) / day_open * 100.0, 3),
                "range_pct": round(day_range / day_open * 100.0, 3),
                "poc_rel": round(float(poc_rel), 4),
                "vah_rel": round(float(vah_rel), 4),
                "val_rel": round(float(val_rel), 4),
                "chunk_idx": find_chunk_idx(chunks, int(times[0])),
                "p_vec": p_vec,
                "e_vec": e_vec,
                "svp_vec": svp_vec,
                "h_bins": h_bins,
            }
        )

    n_days = len(raw_days)
    vectors = np.zeros((n_days, STRIDE_FLOATS), dtype=np.float32)
    meta_days: list[dict] = []

    for i, d in enumerate(raw_days):
        next_day = raw_days[i + 1] if i + 1 < n_days else None
        next_path = np.zeros(NEXT_PATH_BINS, dtype=np.float64)

        if next_day is not None:
            # Verify consecutive trading session (gap <= 4 days to cover weekends/holidays)
            gap_days = (pd.Timestamp(next_day["date"]) - pd.Timestamp(d["date"])).days
            if gap_days <= 4:
                base_c = d["close"]
                next_ret = round((next_day["close"] - base_c) / base_c * 100.0, 3)
                next_hi = round((next_day["high"] - base_c) / base_c * 100.0, 3)
                next_lo = round((next_day["low"] - base_c) / base_c * 100.0, 3)
                next_date = next_day["date"]
                next_path[0] = 0.0
                next_path[1:] = (next_day["h_bins"] - base_c) / base_c * 100.0
            else:
                next_date = None
                next_ret = None
                next_hi = None
                next_lo = None
        else:
            next_date = None
            next_ret = None
            next_hi = None
            next_lo = None

        off = 0
        vectors[i, off : off + PRICE_BINS] = d["p_vec"].astype(np.float32)
        off += PRICE_BINS
        vectors[i, off : off + EMA_BINS] = d["e_vec"].astype(np.float32)
        off += EMA_BINS
        vectors[i, off : off + SVP_BINS] = d["svp_vec"].astype(np.float32)
        off += SVP_BINS
        vectors[i, off : off + NEXT_PATH_BINS] = next_path.astype(np.float32)

        meta_days.append(
            {
                "date": d["date"],
                "start": d["start_ts"],
                "end": d["end_ts"],
                "open": d["open"],
                "high": d["high"],
                "low": d["low"],
                "close": d["close"],
                "ret": d["ret_pct"],
                "rng": d["range_pct"],
                "poc": d["poc_rel"],
                "vah": d["vah_rel"],
                "val": d["val_rel"],
                "chunk": d["chunk_idx"],
                "nextDate": next_date,
                "nextRet": next_ret,
                "nextHigh": next_hi,
                "nextLow": next_lo,
            }
        )

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    vec_path = OUT_DIR / "daily_vectors.bin"
    idx_path = OUT_DIR / "daily_index.json"

    vectors.tofile(vec_path)
    payload = {
        "version": 1,
        "stride": STRIDE_FLOATS,
        "layout": {
            "price": [0, PRICE_BINS],
            "ema": [PRICE_BINS, PRICE_BINS + EMA_BINS],
            "svp": [PRICE_BINS + EMA_BINS, PRICE_BINS + EMA_BINS + SVP_BINS],
            "nextPath": [PRICE_BINS + EMA_BINS + SVP_BINS, STRIDE_FLOATS],
        },
        "count": n_days,
        "days": meta_days,
    }
    idx_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")

    elapsed = time.perf_counter() - t0
    print(f"Indexed {n_days:,} completed daily sessions in {elapsed:.2f}s")
    print(f"  {vec_path.name}: {vec_path.stat().st_size / 1e6:.2f} MB")
    print(f"  {idx_path.name}: {idx_path.stat().st_size / 1e3:.1f} KB")
    print(f"  Range: {meta_days[0]['date']} -> {meta_days[-1]['date']}")


if __name__ == "__main__":
    main()
