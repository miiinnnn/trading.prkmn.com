"""
High-speed TradingView-style Chart API server for continuous NQ 1m futures.

Serves:
  - GET /                -> web/index.html
  - GET /static/*        -> web/*
  - GET /api/meta        -> dataset metadata & rollover schedule
  - GET /api/bars        -> windowed OHLCV + 1h 20 EMA bars with lazy loading
                            params: tf (1m|3m|5m|15m|30m|1h|4h|1D), adj (1|0),
                                    to (unix sec), from (unix sec), around (unix sec), limit (int)
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import pandas as pd
from aiohttp import web


ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_continuous.parquet"
META_PATH = ROOT_DIR / "data" / "processed" / "nq_1m_rollovers.json"
WEB_DIR = ROOT_DIR / "web"

VALID_TFS = {
    "1m": None,
    "3m": "3min",
    "5m": "5min",
    "15m": "15min",
    "30m": "30min",
    "1h": "1h",
    "4h": "4h",
    "1D": "1D",
}


def compute_mtf_1h_ema20(index_utc: pd.DatetimeIndex, close_series: pd.Series) -> np.ndarray:
    """
    Compute smooth 1h 20 EMA projected onto every 1m bar.

    1. Aggregate 1m closes to 1h closes and compute 20-period EMA on 1h bars.
    2. Anchor each 1h EMA value at the final 1m bar of that 1h bucket,
       then linearly interpolate across intermediate 1m bars so the line
       matches exact 1h 20 EMA values without 1-minute wiggle noise.
    """
    hour_bucket = index_utc.floor("h")
    h1_close = close_series.groupby(hour_bucket).last()
    h1_ema = h1_close.ewm(span=20, adjust=False).mean()

    # Anchor exact 1h EMA at the last bar of each 1h bucket, interpolate smoothly in between
    is_bucket_end = hour_bucket != pd.Series(hour_bucket).shift(-1).to_numpy()
    anchored = pd.Series(np.nan, index=index_utc, dtype=np.float64)
    anchored.iloc[is_bucket_end] = hour_bucket[is_bucket_end].map(h1_ema).to_numpy(dtype=np.float64)
    smooth_ema = anchored.interpolate(method="linear").bfill().ffill()
    return np.round(smooth_ema.to_numpy(dtype=np.float64), 2)


class ChartDataStore:
    def __init__(self, parquet_path: Path, meta_path: Path) -> None:
        t0 = time.perf_counter()
        print(f"Loading {parquet_path} ...")
        df = pd.read_parquet(parquet_path)
        self.meta = json.loads(meta_path.read_text(encoding="utf-8"))

        print("Computing 1h 20 EMA (B-ADJ & RAW) ...")
        df["ema_adj"] = compute_mtf_1h_ema20(df.index, df["close"])
        df["ema_raw"] = compute_mtf_1h_ema20(df.index, df["raw_close"])

        self.df_1m = df
        self.cache: dict[tuple[str, bool], dict[str, np.ndarray]] = {}

        # Pre-populate 1m arrays for instant serving
        self.cache[("1m", True)] = self._df_to_arrays(df, adj=True)
        self.cache[("1m", False)] = self._df_to_arrays(df, adj=False)

        elapsed = time.perf_counter() - t0
        print(f"Ready: {len(df):,} 1m bars loaded in {elapsed:.2f}s")

    @staticmethod
    def _df_to_arrays(df: pd.DataFrame, adj: bool) -> dict[str, np.ndarray]:
        if adj:
            o, h, l, c, e = "open", "high", "low", "close", "ema_adj"
        else:
            o, h, l, c, e = "raw_open", "raw_high", "raw_low", "raw_close", "ema_raw"
        return {
            "time": df["time"].to_numpy(dtype=np.int64),
            "open": df[o].to_numpy(dtype=np.float64),
            "high": df[h].to_numpy(dtype=np.float64),
            "low": df[l].to_numpy(dtype=np.float64),
            "close": df[c].to_numpy(dtype=np.float64),
            "volume": df["volume"].to_numpy(dtype=np.int64),
            "ema": df[e].to_numpy(dtype=np.float64),
            "symbol": df["symbol"].to_numpy(dtype=str),
        }

    def get_series(self, tf: str, adj: bool) -> dict[str, np.ndarray]:
        key = (tf, adj)
        if key in self.cache:
            return self.cache[key]

        rule = VALID_TFS[tf]
        assert rule is not None
        df = self.df_1m
        if adj:
            o, h, l, c, e = "open", "high", "low", "close", "ema_adj"
        else:
            o, h, l, c, e = "raw_open", "raw_high", "raw_low", "raw_close", "ema_raw"

        agg = (
            df[[o, h, l, c, "volume", e, "symbol"]]
            .resample(rule, label="left", closed="left")
            .agg(
                {
                    o: "first",
                    h: "max",
                    l: "min",
                    c: "last",
                    "volume": "sum",
                    e: "last",
                    "symbol": "last",
                }
            )
            .dropna(subset=[o])
        )
        times = (agg.index.astype("int64") // 10**9).to_numpy(dtype=np.int64)
        arrays = {
            "time": times,
            "open": agg[o].to_numpy(dtype=np.float64),
            "high": agg[h].to_numpy(dtype=np.float64),
            "low": agg[l].to_numpy(dtype=np.float64),
            "close": agg[c].to_numpy(dtype=np.float64),
            "volume": agg["volume"].to_numpy(dtype=np.int64),
            "ema": agg[e].to_numpy(dtype=np.float64),
            "symbol": agg["symbol"].to_numpy(dtype=str),
        }
        self.cache[key] = arrays
        return arrays

    def query_bars(
        self,
        tf: str = "1m",
        adj: bool = True,
        to_ts: int | None = None,
        from_ts: int | None = None,
        around_ts: int | None = None,
        limit: int = 2500,
    ) -> dict:
        arr = self.get_series(tf, adj)
        times = arr["time"]
        n = len(times)
        limit = max(10, min(limit, 15000))

        if around_ts is not None:
            center = int(np.searchsorted(times, around_ts, side="left"))
            half = limit // 2
            start = max(0, center - half)
            end = min(n, start + limit)
            start = max(0, end - limit)
        elif from_ts is not None and to_ts is not None:
            start = int(np.searchsorted(times, from_ts, side="left"))
            end = int(np.searchsorted(times, to_ts, side="right"))
            if end - start > limit:
                start = end - limit
        elif from_ts is not None:
            start = int(np.searchsorted(times, from_ts, side="right"))
            end = min(n, start + limit)
        elif to_ts is not None:
            end = int(np.searchsorted(times, to_ts, side="left"))
            start = max(0, end - limit)
        else:
            end = n
            start = max(0, end - limit)

        return {
            "tf": tf,
            "adj": adj,
            "total": n,
            "has_more_left": start > 0,
            "has_more_right": end < n,
            "start_index": start,
            "end_index": end,
            "t": arr["time"][start:end].tolist(),
            "o": arr["open"][start:end].tolist(),
            "h": arr["high"][start:end].tolist(),
            "l": arr["low"][start:end].tolist(),
            "c": arr["close"][start:end].tolist(),
            "v": arr["volume"][start:end].tolist(),
            "ema": arr["ema"][start:end].tolist(),
            "sym": arr["symbol"][start:end].tolist(),
        }


def create_app(store: ChartDataStore) -> web.Application:
    app = web.Application()

    async def handle_index(_request: web.Request) -> web.FileResponse:
        return web.FileResponse(WEB_DIR / "index.html")

    async def handle_meta(_request: web.Request) -> web.Response:
        arr = store.get_series("1m", True)
        payload = {
            **store.meta,
            "start_ts": int(arr["time"][0]),
            "end_ts": int(arr["time"][-1]),
            "timeframes": list(VALID_TFS.keys()),
        }
        return web.json_response(payload)

    async def handle_bars(request: web.Request) -> web.Response:
        q = request.rel_url.query
        tf = q.get("tf", "1m")
        if tf not in VALID_TFS:
            return web.json_response({"error": f"Invalid timeframe: {tf}"}, status=400)

        adj = q.get("adj", "1") not in ("0", "false", "False")
        limit = int(q.get("limit", "2500"))
        to_ts = int(q["to"]) if "to" in q and q["to"] else None
        from_ts = int(q["from"]) if "from" in q and q["from"] else None
        around_ts = int(q["around"]) if "around" in q and q["around"] else None

        data = store.query_bars(
            tf=tf,
            adj=adj,
            to_ts=to_ts,
            from_ts=from_ts,
            around_ts=around_ts,
            limit=limit,
        )
        return web.json_response(data)

    app.router.add_get("/", handle_index)
    app.router.add_get("/api/meta", handle_meta)
    app.router.add_get("/api/bars", handle_bars)
    app.router.add_static("/static", WEB_DIR, show_index=False)
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="NQ 1m TradingView-style Chart Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    store = ChartDataStore(DATA_PATH, META_PATH)
    app = create_app(store)
    print(f"Serving chart viewer at http://{args.host}:{args.port}")
    web.run_app(app, host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
