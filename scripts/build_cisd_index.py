"""
Scan 5 years of NQ continuous 1m data for high-probability CISD (Change in State of Delivery)
setups across 1m, 5m, and 15m timeframes where Swing Stop-Loss yields >= 1:3 R:R before SL is hit.

CISD Definition:
  - Bullish (Long):
      1. A consecutive down-close run (close < open) makes a local swing low (lowest low in lookback).
      2. cisd_level = open of the first candle in that down-close run.
      3. Within 1..6 bars, a bullish candle closes strictly above cisd_level without breaking swing_low.
      4. Entry = close of confirmation bar; SL = swing_low (min low from run start..entry bar).
      5. Risk = Entry - SL (>= min_risk_pt to filter micro-chop).
      6. Walk forward up to max_hold_bars until low <= SL; compute max_rr = (max_high - Entry) / Risk.
      7. Keep events with max_rr >= 3.0.
  - Bearish (Short):
      Exact mirror using a consecutive up-close run making a local swing high.

Outputs:
  - public/data/cisd_index.json
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

from build_va_patterns import classify_nearest_session, find_chunk_idx


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
MANIFEST_PATH = ROOT_DIR / "public" / "data" / "manifest.json"
OUT_PATH = ROOT_DIR / "public" / "data" / "cisd_index.json"

TF_CONFIGS = [
    # (tf_name, bucket_sec, swing_lookback, min_risk_pt, max_hold_bars, cooldown_bars)
    # max_hold_bars=1440 (>23h CME day) so positions hold until SL or same-day CME close (17:00 ET)
    ("1m", 60, 12, 12.0, 1440, 15),
]


def aggregate_tf(df: pd.DataFrame, bucket_sec: int) -> pd.DataFrame:
    if bucket_sec == 60:
        return df[["time", "open", "high", "low", "close"]].copy()
    buckets = (df["time"].to_numpy(dtype=np.int64) // bucket_sec) * bucket_sec
    agg = df.groupby(buckets, sort=True).agg(
        open=("open", "first"),
        high=("high", "max"),
        low=("low", "min"),
        close=("close", "last"),
    )
    agg.insert(0, "time", agg.index.to_numpy(dtype=np.int64))
    return agg.reset_index(drop=True)


def scan_cisd_for_tf(
    bars: pd.DataFrame,
    tf_name: str,
    swing_lookback: int,
    min_risk_pt: float,
    max_hold_bars: int,
    cooldown_bars: int,
    chunks: list[dict],
) -> list[dict]:
    times = bars["time"].to_numpy(dtype=np.int64)
    opens = bars["open"].to_numpy(dtype=np.float64)
    highs = bars["high"].to_numpy(dtype=np.float64)
    lows = bars["low"].to_numpy(dtype=np.float64)
    closes = bars["close"].to_numpy(dtype=np.float64)
    n = len(times)
    if n < swing_lookback + 10:
        return []

    # Precompute ET minutes and CME trading day (18:00 ET .. 17:00 ET next day)
    ts_et = pd.to_datetime(times, unit="s", utc=True).tz_convert("America/New_York")
    et_mins = (ts_et.hour * 60 + ts_et.minute).to_numpy(dtype=np.int32)
    shifted = ts_et + pd.Timedelta(hours=6)
    cme_days = (shifted.year * 10000 + shifted.month * 100 + shifted.day).to_numpy(dtype=np.int32)

    events: list[dict] = []
    block_long_until = -1
    block_short_until = -1
    confirm_window = 12

    for i in range(swing_lookback + 1, n - 2):
        # Reset daily wave blocks at CME trading day boundary (no overnight carryover)
        if cme_days[i] != cme_days[i - 1]:
            block_long_until = -1
            block_short_until = -1
        day_i = cme_days[i]

        # --- Bullish CISD check (swing-low anchored) ---
        if closes[i] > opens[i] and i > block_long_until:
            win_start = max(0, i - confirm_window)
            sl_idx = win_start + int(np.argmin(lows[win_start : i + 1]))
            if sl_idx <= i and cme_days[sl_idx] == day_i:
                swing_low = float(lows[sl_idx])
                lb_start = max(0, sl_idx - swing_lookback)
                if swing_low <= float(lows[lb_start : i + 1].min()) + 1e-9:
                    # Find the down-close series that created this swing low (handles sweep-and-close on bar i)
                    j = sl_idx - 1 if sl_idx == i else sl_idx
                    if j >= 0 and closes[j] >= opens[j] and j >= 1 and closes[j - 1] < opens[j - 1]:
                        j -= 1
                    if j >= 0 and closes[j] < opens[j] and cme_days[j] == day_i:
                        run_start = j
                        while (
                            run_start > 0
                            and closes[run_start - 1] < opens[run_start - 1]
                            and cme_days[run_start - 1] == day_i
                        ):
                            run_start -= 1

                        cisd_lvl = float(opens[run_start])
                        # First close strictly above cisd_lvl since the swing low
                        prev_ok = (sl_idx == i) or (float(closes[sl_idx:i].max()) <= cisd_lvl)
                        if closes[i] > cisd_lvl and prev_ok:
                            entry = float(closes[i])
                            risk = entry - swing_low
                            if risk >= min_risk_pt:
                                # Forward scan until SL hit, CME day close (no overnight), or max_hold_bars
                                max_fav = 0.0
                                max_px = entry
                                max_idx = i
                                hit3_ts = None
                                tp3 = entry + 3.0 * risk
                                end_k = min(n, i + 1 + max_hold_bars)
                                for k in range(i + 1, end_k):
                                    if cme_days[k] != day_i:
                                        break
                                    # Conservative intrabar ordering: if SL hit on this bar, stop before counting high
                                    if lows[k] <= swing_low:
                                        break
                                    fav = highs[k] - entry
                                    if fav > max_fav:
                                        max_fav = fav
                                        max_px = float(highs[k])
                                        max_idx = k
                                    if hit3_ts is None and highs[k] >= tp3:
                                        hit3_ts = int(times[k])
                                max_rr = max_fav / risk
                                if max_rr >= 3.0 and hit3_ts is not None:
                                    events.append(
                                        {
                                            "tf": tf_name,
                                            "side": "long",
                                            "ts": int(times[i]),
                                            "runTs": int(times[run_start]),
                                            "hit3Ts": hit3_ts,
                                            "maxTs": int(times[max_idx]),
                                            "lvl": round(cisd_lvl, 2),
                                            "entry": round(entry, 2),
                                            "sl": round(swing_low, 2),
                                            "maxPx": round(max_px, 2),
                                            "risk": round(risk, 2),
                                            "rr": round(max_rr, 2),
                                            "sess": classify_nearest_session(int(et_mins[i])),
                                            "chunk": find_chunk_idx(chunks, int(times[i])),
                                        }
                                    )
                                    # Skip all mid-move same-side CISDs until this move finishes reaching its peak
                                    block_long_until = max(i + cooldown_bars, max_idx)
                                    # An opposing swing/CISD starts a new wave, so allow fresh short entries
                                    block_short_until = -1

        # --- Bearish CISD check (swing-high anchored) ---
        if closes[i] < opens[i] and i > block_short_until:
            win_start = max(0, i - confirm_window)
            sh_idx = win_start + int(np.argmax(highs[win_start : i + 1]))
            if sh_idx <= i and cme_days[sh_idx] == day_i:
                swing_high = float(highs[sh_idx])
                lb_start = max(0, sh_idx - swing_lookback)
                if swing_high >= float(highs[lb_start : i + 1].max()) - 1e-9:
                    # Find the up-close series that created this swing high (handles sweep-and-close on bar i)
                    j = sh_idx - 1 if sh_idx == i else sh_idx
                    if j >= 0 and closes[j] <= opens[j] and j >= 1 and closes[j - 1] > opens[j - 1]:
                        j -= 1
                    if j >= 0 and closes[j] > opens[j] and cme_days[j] == day_i:
                        run_start = j
                        while (
                            run_start > 0
                            and closes[run_start - 1] > opens[run_start - 1]
                            and cme_days[run_start - 1] == day_i
                        ):
                            run_start -= 1

                        cisd_lvl = float(opens[run_start])
                        # First close strictly below cisd_lvl since the swing high
                        prev_ok = (sh_idx == i) or (float(closes[sh_idx:i].min()) >= cisd_lvl)
                        if closes[i] < cisd_lvl and prev_ok:
                            entry = float(closes[i])
                            risk = swing_high - entry
                            if risk >= min_risk_pt:
                                max_fav = 0.0
                                max_px = entry
                                max_idx = i
                                hit3_ts = None
                                tp3 = entry - 3.0 * risk
                                end_k = min(n, i + 1 + max_hold_bars)
                                for k in range(i + 1, end_k):
                                    if cme_days[k] != day_i:
                                        break
                                    if highs[k] >= swing_high:
                                        break
                                    fav = entry - lows[k]
                                    if fav > max_fav:
                                        max_fav = fav
                                        max_px = float(lows[k])
                                        max_idx = k
                                    if hit3_ts is None and lows[k] <= tp3:
                                        hit3_ts = int(times[k])
                                max_rr = max_fav / risk
                                if max_rr >= 3.0 and hit3_ts is not None:
                                    events.append(
                                        {
                                            "tf": tf_name,
                                            "side": "short",
                                            "ts": int(times[i]),
                                            "runTs": int(times[run_start]),
                                            "hit3Ts": hit3_ts,
                                            "maxTs": int(times[max_idx]),
                                            "lvl": round(cisd_lvl, 2),
                                            "entry": round(entry, 2),
                                            "sl": round(swing_high, 2),
                                            "maxPx": round(max_px, 2),
                                            "risk": round(risk, 2),
                                            "rr": round(max_rr, 2),
                                            "sess": classify_nearest_session(int(et_mins[i])),
                                            "chunk": find_chunk_idx(chunks, int(times[i])),
                                        }
                                    )
                                    block_short_until = max(i + cooldown_bars, max_idx)
                                    block_long_until = -1

    events.sort(key=lambda e: e["ts"], reverse=True)
    return events


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    chunks = manifest["chunks"]

    by_tf: dict[str, list[dict]] = {}
    for tf_name, bsec, lb, min_r, hold, cd in TF_CONFIGS:
        bars = aggregate_tf(df, bsec)
        ev = scan_cisd_for_tf(bars, tf_name, lb, min_r, hold, cd, chunks)
        by_tf[tf_name] = ev
        print(f"  {tf_name}: {len(ev):,} setups (min_risk={min_r}pt, >=3R)")

    payload = {
        "version": 1,
        "byTf": by_tf,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    elapsed = time.perf_counter() - t0
    print(f"Saved {OUT_PATH} ({OUT_PATH.stat().st_size / 1e3:.1f} KB) in {elapsed:.2f}s")


if __name__ == "__main__":
    main()
