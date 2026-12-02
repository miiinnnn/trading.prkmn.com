"""
Extract historical Previous-Day VAH Upper Breakout -> Retest
and Previous-Day VAL Lower Breakout -> Retest events from NQ 1m continuous data.

Definitions (matching chart's 100-row, 70% Value Area SVP):
  - VAH Breakout -> Retest ("vah"):
      1. Price starts below prev_VAH (or crosses from below prev_VAH).
      2. A 1m bar closes above prev_VAH and price moves at least `min_break` above prev_VAH
         (max(5.0 pt, 3% of prev day range)) to filter 1-tick chop.
      3. Later in the same CME session, a 1m bar pulls back to touch prev_VAH (low <= prev_VAH).
  - VAL Breakout -> Retest ("val"):
      1. Price starts above prev_VAL (or crosses from above prev_VAL).
      2. A 1m bar closes below prev_VAL and price moves at least `min_break` below prev_VAL.
      3. Later in the same CME session, a 1m bar rallies back to touch prev_VAL (high >= prev_VAL).

Outputs:
  - public/data/va_retests.json  (compact list of all detected events + 60m post-retest stats)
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
OUT_PATH = ROOT_DIR / "public" / "data" / "va_retests.json"

SVP_ROWS = 100
MIN_SESSION_BARS = 1000
COOLDOWN_BARS = 30  # avoid duplicate triggers within 30 minutes for the same level


def compute_session_va(lows: np.ndarray, highs: np.ndarray, vols: np.ndarray) -> tuple[float, float, float]:
    """Compute exact 100-row, 70% Value Area (VAL, POC, VAH) matching web/public chart."""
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


def classify_session(et_min: int) -> str:
    if 20 * 60 <= et_min < 24 * 60:
        return "asia"
    if 2 * 60 <= et_min < 5 * 60:
        return "london"
    if 9 * 60 + 30 <= et_min < 11 * 60:
        return "ny_am"
    if 13 * 60 <= et_min < 16 * 60 + 30:
        return "ny_pm"
    return "other"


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

    ts_et = df.index.tz_convert("America/New_York")
    shifted = ts_et + pd.Timedelta(hours=6)
    df["trade_date"] = shifted.strftime("%Y-%m-%d")
    df["et_min"] = ts_et.hour * 60 + ts_et.minute

    sessions = []
    for trade_date, grp in df.groupby("trade_date", sort=True):
        if len(grp) < MIN_SESSION_BARS:
            continue
        lows = grp["low"].to_numpy(dtype=np.float64)
        highs = grp["high"].to_numpy(dtype=np.float64)
        vols = grp["volume"].to_numpy(dtype=np.float64)
        val_p, poc_p, vah_p = compute_session_va(lows, highs, vols)
        sessions.append(
            {
                "date": str(trade_date),
                "times": grp["time"].to_numpy(dtype=np.int64),
                "opens": grp["open"].to_numpy(dtype=np.float64),
                "highs": highs,
                "lows": lows,
                "closes": grp["close"].to_numpy(dtype=np.float64),
                "et_mins": grp["et_min"].to_numpy(dtype=np.int64),
                "val": val_p,
                "poc": poc_p,
                "vah": vah_p,
                "range": float(highs.max() - lows.min()),
            }
        )

    events: list[dict] = []

    for s_idx in range(1, len(sessions)):
        prev = sessions[s_idx - 1]
        curr = sessions[s_idx]

        # Ensure consecutive trading days (allow weekend/holiday up to 4 calendar days)
        gap_days = (pd.Timestamp(curr["date"]) - pd.Timestamp(prev["date"])).days
        if gap_days > 4:
            continue

        prev_vah = prev["vah"]
        prev_val = prev["val"]
        min_break = max(5.0, prev["range"] * 0.03)

        times = curr["times"]
        highs = curr["highs"]
        lows = curr["lows"]
        closes = curr["closes"]
        et_mins = curr["et_mins"]
        n = len(times)

        # --- 1. Track VAH upper breakout -> pullback touch to VAH ---
        # State: 0 = waiting for price below VAH, 1 = below VAH ready for breakout,
        #        2 = broke above VAH (waiting for excursion >= min_break), 3 = excursion confirmed (waiting for touch)
        vah_state = 1 if closes[0] < prev_vah else 0
        vah_break_idx = -1
        vah_max_above = prev_vah
        vah_last_trigger = -COOLDOWN_BARS

        # --- 2. Track VAL lower breakout -> bounce touch to VAL ---
        val_state = 1 if closes[0] > prev_val else 0
        val_break_idx = -1
        val_min_below = prev_val
        val_last_trigger = -COOLDOWN_BARS

        for i in range(n):
            c = closes[i]
            h = highs[i]
            l = lows[i]

            # VAH state machine
            if vah_state == 0:
                if c < prev_vah:
                    vah_state = 1
            elif vah_state == 1:
                if c > prev_vah and (i - vah_last_trigger) >= COOLDOWN_BARS:
                    vah_break_idx = i
                    vah_max_above = h
                    if (h - prev_vah) >= min_break:
                        vah_state = 3
                    else:
                        vah_state = 2
            elif vah_state == 2:
                if h > vah_max_above:
                    vah_max_above = h
                if (vah_max_above - prev_vah) >= min_break:
                    vah_state = 3
                elif c < prev_vah:
                    vah_state = 1
            elif vah_state == 3:
                if h > vah_max_above:
                    vah_max_above = h
                if l <= prev_vah:
                    # Retest touch detected! Measure post-retest 60m outcome (Long direction)
                    end_w = min(n, i + 61)
                    fut_h = float(highs[i:end_w].max())
                    fut_l = float(lows[i:end_w].min())
                    fut_c = float(closes[end_w - 1])
                    mfe = round(fut_h - prev_vah, 2)
                    mae = round(fut_l - prev_vah, 2)
                    ret60 = round(fut_c - prev_vah, 2)
                    ret_eod = round(float(closes[-1]) - prev_vah, 2)

                    events.append(
                        {
                            "type": "vah",
                            "date": curr["date"],
                            "prevDate": prev["date"],
                            "level": prev_vah,
                            "breakTs": int(times[vah_break_idx]),
                            "retestTs": int(times[i]),
                            "excursion": round(vah_max_above - prev_vah, 2),
                            "session": classify_session(int(et_mins[i])),
                            "mfe60": mfe,
                            "mae60": mae,
                            "ret60": ret60,
                            "retEod": ret_eod,
                            "held": bool(fut_c > prev_vah),
                            "chunk": find_chunk_idx(chunks, int(times[i])),
                            "prevChunk": find_chunk_idx(chunks, int(prev["times"][0])),
                        }
                    )
                    vah_last_trigger = i
                    vah_state = 1 if c < prev_vah else 0

            # VAL state machine
            if val_state == 0:
                if c > prev_val:
                    val_state = 1
            elif val_state == 1:
                if c < prev_val and (i - val_last_trigger) >= COOLDOWN_BARS:
                    val_break_idx = i
                    val_min_below = l
                    if (prev_val - l) >= min_break:
                        val_state = 3
                    else:
                        val_state = 2
            elif val_state == 2:
                if l < val_min_below:
                    val_min_below = l
                if (prev_val - val_min_below) >= min_break:
                    val_state = 3
                elif c > prev_val:
                    val_state = 1
            elif val_state == 3:
                if l < val_min_below:
                    val_min_below = l
                if h >= prev_val:
                    # Retest touch detected! Measure post-retest 60m outcome (Short direction: positive = moved down)
                    end_w = min(n, i + 61)
                    fut_h = float(highs[i:end_w].max())
                    fut_l = float(lows[i:end_w].min())
                    fut_c = float(closes[end_w - 1])
                    mfe = round(prev_val - fut_l, 2)
                    mae = round(prev_val - fut_h, 2)
                    ret60 = round(prev_val - fut_c, 2)
                    ret_eod = round(prev_val - float(closes[-1]), 2)

                    events.append(
                        {
                            "type": "val",
                            "date": curr["date"],
                            "prevDate": prev["date"],
                            "level": prev_val,
                            "breakTs": int(times[val_break_idx]),
                            "retestTs": int(times[i]),
                            "excursion": round(prev_val - val_min_below, 2),
                            "session": classify_session(int(et_mins[i])),
                            "mfe60": mfe,
                            "mae60": mae,
                            "ret60": ret60,
                            "retEod": ret_eod,
                            "held": bool(fut_c < prev_val),
                            "chunk": find_chunk_idx(chunks, int(times[i])),
                            "prevChunk": find_chunk_idx(chunks, int(prev["times"][0])),
                        }
                    )
                    val_last_trigger = i
                    val_state = 1 if c > prev_val else 0

    # Sort newest first
    events.sort(key=lambda e: e["retestTs"], reverse=True)

    vah_ev = [e for e in events if e["type"] == "vah"]
    val_ev = [e for e in events if e["type"] == "val"]
    vah_held = sum(1 for e in vah_ev if e["held"])
    val_held = sum(1 for e in val_ev if e["held"])

    payload = {
        "version": 1,
        "total": len(events),
        "vahCount": len(vah_ev),
        "valCount": len(val_ev),
        "events": events,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")

    elapsed = time.perf_counter() - t0
    print(f"Detected {len(events):,} events in {elapsed:.2f}s -> {OUT_PATH} ({OUT_PATH.stat().st_size / 1e3:.1f} KB)")
    print(f"  VAH Breakout->Retest: {len(vah_ev):,} (60m held: {vah_held}/{len(vah_ev)} = {vah_held/max(1,len(vah_ev))*100:.1f}%)")
    print(f"  VAL Breakout->Retest: {len(val_ev):,} (60m held: {val_held}/{len(val_ev)} = {val_held/max(1,len(val_ev))*100:.1f}%)")


if __name__ == "__main__":
    main()
