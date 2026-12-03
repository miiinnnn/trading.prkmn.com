"""
Build complete Previous-Day VAH/POC/VAL Touch Pattern Index for all 1,287+ CME daily sessions.

Classifies every consecutive completed CME daily session by:
  1. touchCount : 0 | 1 | 2 | 3 (how many of prev VAH, POC, VAL were touched during the day)
  2. pattern    : sub-pattern key combining touch sequence (and open zone for 0/1-touch)
  3. closeZone  : "above" (> prev VAH) | "inside" (prev VAL..VAH) | "below" (< prev VAL)
  4. touches    : ordered list of { level: "VAH"|"POC"|"VAL", ts: unix_sec, price: float }

Outputs:
  - public/data/va_patterns.json (~280 KB)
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
OUT_PATH = ROOT_DIR / "public" / "data" / "va_patterns.json"

SVP_ROWS = 100
MIN_SESSION_BARS = 1000


def compute_session_va(lows: np.ndarray, highs: np.ndarray, vols: np.ndarray) -> tuple[float, float, float]:
    """Compute exact 100-row, 70% Value Area (VAL, POC, VAH) matching the frontend SVP."""
    min_p = float(lows.min())
    max_p = float(highs.max())
    if max_p <= min_p:
        return min_p, min_p, max_p

    row_h = (max_p - min_p) / SVP_ROWS
    bins = np.zeros(SVP_ROWS, dtype=np.float64)

    for lo, hi, v in zip(lows, highs, vols):
        if v <= 0:
            continue
        if hi <= lo:
            r = max(0, min(SVP_ROWS - 1, int((lo - min_p) / row_h)))
            bins[r] += v
        else:
            r0 = max(0, min(SVP_ROWS - 1, int((lo - min_p) / row_h)))
            r1 = max(0, min(SVP_ROWS - 1, int((hi - min_p) / row_h)))
            if r0 == r1:
                bins[r0] += v
            else:
                span = hi - lo
                for r in range(r0, r1 + 1):
                    b_lo = min_p + r * row_h
                    b_hi = b_lo + row_h
                    ov = min(hi, b_hi) - max(lo, b_lo)
                    if ov > 0:
                        bins[r] += v * (ov / span)

    tot = bins.sum()
    if tot <= 0:
        return min_p, (min_p + max_p) * 0.5, max_p

    poc_idx = int(np.argmax(bins))
    target = tot * 0.70
    va_lo = poc_idx
    va_hi = poc_idx
    acc = bins[poc_idx]

    while acc < target and (va_lo > 0 or va_hi < SVP_ROWS - 1):
        up1 = bins[va_hi + 1] if va_hi + 1 < SVP_ROWS else 0.0
        up2 = bins[va_hi + 2] if va_hi + 2 < SVP_ROWS else 0.0
        dn1 = bins[va_lo - 1] if va_lo - 1 >= 0 else 0.0
        dn2 = bins[va_lo - 2] if va_lo - 2 >= 0 else 0.0
        can_up = va_hi < SVP_ROWS - 1
        can_dn = va_lo > 0
        if can_up and (not can_dn or (up1 + up2) >= (dn1 + dn2)):
            if va_hi + 1 < SVP_ROWS:
                va_hi += 1
                acc += bins[va_hi]
            if acc < target and va_hi + 1 < SVP_ROWS:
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

    val_p = round(min_p + va_lo * row_h, 2)
    poc_p = round(min_p + (poc_idx + 0.5) * row_h, 2)
    vah_p = round(min_p + (va_hi + 1.0) * row_h, 2)
    return val_p, poc_p, vah_p


def find_chunk_idx(chunks: list[dict], ts: int) -> int:
    for i, c in enumerate(chunks):
        if c["start"] <= ts <= c["end"]:
            return i
    return max(0, len(chunks) - 1)

# Session windows in CME Globex trading-day minutes (18:00 ET = 0 .. 17:00 ET = 1380)
# Linear distance within the same CME day prevents 18:00-18:14 ET from wrapping to previous day's NY PM.
CME_SESSION_DEFS = (
    ("asia", 120, 360),     # 20:00 - 00:00 ET
    ("london", 480, 660),   # 02:00 - 05:00 ET
    ("ny_am", 930, 1020),   # 09:30 - 11:00 ET
    ("ny_pm", 1140, 1350),  # 13:00 - 16:30 ET
)


def classify_nearest_session(et_minutes: int) -> str:
    g = (et_minutes - 18 * 60) % 1440
    best_id = CME_SESSION_DEFS[0][0]
    best_dist = 10**9
    for sid, start_g, end_g in CME_SESSION_DEFS:
        if start_g <= g < end_g:
            return sid
        d = (start_g - g) if g < start_g else (g - end_g)
        if d < best_dist:
            best_dist = d
            best_id = sid
    return best_id


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    chunks = manifest["chunks"]

    ts_et = df.index.tz_convert("America/New_York")
    shifted = ts_et + pd.Timedelta(hours=6)
    df["trade_date"] = shifted.strftime("%Y-%m-%d")
    df["et_min"] = (ts_et.hour * 60 + ts_et.minute).astype(np.int32)

    sessions = []
    for trade_date, grp in df.groupby("trade_date", sort=True):
        if len(grp) < MIN_SESSION_BARS:
            continue
        opens = grp["open"].to_numpy(dtype=np.float64)
        highs = grp["high"].to_numpy(dtype=np.float64)
        lows = grp["low"].to_numpy(dtype=np.float64)
        closes = grp["close"].to_numpy(dtype=np.float64)
        vols = grp["volume"].to_numpy(dtype=np.float64)
        times = grp["time"].to_numpy(dtype=np.int64)
        et_mins = grp["et_min"].to_numpy(dtype=np.int32)
        val_p, poc_p, vah_p = compute_session_va(lows, highs, vols)
        sessions.append(
            {
                "date": str(trade_date),
                "times": times,
                "et_mins": et_mins,
                "opens": opens,
                "highs": highs,
                "lows": lows,
                "closes": closes,
                "val": val_p,
                "poc": poc_p,
                "vah": vah_p,
            }
        )

    days_out: list[dict] = []

    for i in range(1, len(sessions)):
        prev = sessions[i - 1]
        curr = sessions[i]
        gap_days = (pd.Timestamp(curr["date"]) - pd.Timestamp(prev["date"])).days
        if gap_days > 4:
            continue

        lo = curr["lows"]
        hi = curr["highs"]
        times = curr["times"]
        op = float(curr["opens"][0])
        cl = float(curr["closes"][-1])
        ret_pct = round((cl - op) / op * 100.0, 2)
        rng_pct = round((float(hi.max()) - float(lo.min())) / op * 100.0, 2)

        def first_touch(lvl: float) -> int:
            idx = np.flatnonzero((lo <= lvl) & (hi >= lvl))
            return int(idx[0]) if len(idx) > 0 else -1

        tv = first_touch(prev["vah"])
        tp = first_touch(prev["poc"])
        tl = first_touch(prev["val"])

        raw_hits = []
        if tv >= 0:
            raw_hits.append((tv, "VAH", prev["vah"]))
        if tp >= 0:
            raw_hits.append((tp, "POC", prev["poc"]))
        if tl >= 0:
            raw_hits.append((tl, "VAL", prev["val"]))
        raw_hits.sort(key=lambda x: x[0])

        k = len(raw_hits)

        if op > prev["vah"]:
            open_zone = "above"
        elif op < prev["val"]:
            open_zone = "below"
        else:
            open_zone = "inside"

        if cl > prev["vah"]:
            close_zone = "above"
        elif cl < prev["val"]:
            close_zone = "below"
        else:
            close_zone = "inside"

        # Determine clean sub-pattern key
        if k == 0:
            if open_zone == "above":
                pattern = "VAH 위 유지"
            elif open_zone == "below":
                pattern = "VAL 아래 유지"
            else:
                pattern = "VA 안 갇힘"
        elif k == 1:
            lvl_name = raw_hits[0][1]
            if lvl_name == "VAH":
                pattern = "VAH 위→지지" if open_zone == "above" else "VA→VAH 돌파"
            elif lvl_name == "VAL":
                pattern = "VAL 아래→저항" if open_zone == "below" else "VA→VAL 이탈"
            else:
                pattern = "POC 단독"
        else:
            pattern = "→".join(h[1] for h in raw_hits)

        touches = [
            {"lvl": h[1], "ts": int(times[h[0]]), "px": float(h[2])}
            for h in raw_hits
        ]

        # First 1m bar closing outside previous day's Value Area (close > VAH or close < VAL)
        closes_arr = curr["closes"]
        et_mins_arr = curr["et_mins"]
        out_idx = np.flatnonzero((closes_arr > prev["vah"]) | (closes_arr < prev["val"]))
        if len(out_idx) > 0:
            fi = int(out_idx[0])
            out_sess = classify_nearest_session(int(et_mins_arr[fi]))
            out_dir = "above" if closes_arr[fi] > prev["vah"] else "below"
            out_ts = int(times[fi])
        else:
            out_sess = "none"
            out_dir = None
            out_ts = None

        days_out.append(
            {
                "date": curr["date"],
                "prevDate": prev["date"],
                "k": k,
                "pat": pattern,
                "openZone": open_zone,
                "closeZone": close_zone,
                "outSess": out_sess,
                "outDir": out_dir,
                "outTs": out_ts,
                "ret": ret_pct,
                "rng": rng_pct,
                "vah": prev["vah"],
                "poc": prev["poc"],
                "val": prev["val"],
                "touches": touches,
                "chunk": find_chunk_idx(chunks, int(times[0])),
                "prevChunk": find_chunk_idx(chunks, int(prev["times"][0])),
            }
        )

    # Newest first
    days_out.sort(key=lambda d: d["date"], reverse=True)

    payload = {
        "version": 1,
        "total": len(days_out),
        "days": days_out,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    elapsed = time.perf_counter() - t0
    print(f"Built {len(days_out):,} daily VA pattern records in {elapsed:.2f}s -> {OUT_PATH} ({OUT_PATH.stat().st_size / 1e3:.1f} KB)")
    for k in [0, 1, 2, 3]:
        cnt = sum(1 for d in days_out if d["k"] == k)
        print(f"  k={k}: {cnt} ({cnt/len(days_out)*100:.1f}%)")


if __name__ == "__main__":
    main()
