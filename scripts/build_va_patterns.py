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

from build_va_retest_index import compute_session_va, find_chunk_idx


ROOT_DIR = Path(__file__).resolve().parent.parent
PARQUET_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
MANIFEST_PATH = ROOT_DIR / "public" / "data" / "manifest.json"
OUT_PATH = ROOT_DIR / "public" / "data" / "va_patterns.json"

MIN_SESSION_BARS = 1000


def main() -> None:
    t0 = time.perf_counter()
    print(f"Loading {PARQUET_PATH} ...")
    df = pd.read_parquet(PARQUET_PATH)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    chunks = manifest["chunks"]

    ts_et = df.index.tz_convert("America/New_York")
    shifted = ts_et + pd.Timedelta(hours=6)
    df["trade_date"] = shifted.strftime("%Y-%m-%d")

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
        val_p, poc_p, vah_p = compute_session_va(lows, highs, vols)
        sessions.append(
            {
                "date": str(trade_date),
                "times": times,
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

        days_out.append(
            {
                "date": curr["date"],
                "prevDate": prev["date"],
                "k": k,
                "pat": pattern,
                "openZone": open_zone,
                "closeZone": close_zone,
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
