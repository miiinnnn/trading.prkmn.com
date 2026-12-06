"""
Cost-Minimized Local Static Server + 1-Minute Auto-Poll (`GET /api/poll`).

Cost-minimization optimizations:
  1. Single continuous front-month symbol `ES.v.0` (stype_in="continuous") instead of
     parent `ES.FUT` (avoids paying for 60+ spread & back-month contracts).
  2. In-memory cumulative tail buffer (`tail_bars`): browser reloads or multiple tabs
     never re-fetch already downloaded bars from Databento.
  3. Free `metadata.get_dataset_range()` pre-check: skips paid `timeseries.get_range()`
     completely when no new bar has been published yet.
  4. CME market-closed skip (Fri 17:00 ET -> Sun 18:00 ET & daily 17:00-18:00 ET break).
  5. 55s server-side rate limiter so concurrent tabs share a single upstream poll.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import databento as db
import pandas as pd
from aiohttp import web

from scripts.update_latest import load_api_key


PUBLIC_DIR = ROOT_DIR / "public"
POLL_MIN_INTERVAL = 55.0  # seconds between upstream Databento checks
NEWS_CACHE_TTL = 300.0    # 5 minutes
NEWS_FEEDS = [
    "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
]


@web.middleware
async def no_cache_middleware(request: web.Request, handler):
    resp = await handler(request)
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
    return resp


def _is_cme_closed(utc_ts: pd.Timestamp) -> bool:
    """Return True if the delayed target timestamp falls inside CME Globex closed hours."""
    et = utc_ts.tz_convert("America/New_York")
    wd = et.weekday()  # Mon=0 .. Sun=6
    h = et.hour
    if wd == 5:  # Saturday all day
        return True
    if wd == 4 and h >= 17:  # Friday >= 17:00 ET
        return True
    if wd == 6 and h < 18:  # Sunday < 18:00 ET
        return True
    if h == 17:  # Daily maintenance 17:00-18:00 ET
        return True
    return False


def _fetch_delta_sync(api_key: str, after_ts: int) -> tuple[list[dict], int]:
    """Fetch only strictly new 1m bars after `after_ts` using single symbol ES.v.0."""
    client = db.Historical(api_key)

    # Free metadata call: find exact latest published timestamp
    ds_range = client.metadata.get_dataset_range(dataset="GLBX.MDP3")
    raw_end = ds_range.get("schema", {}).get("ohlcv-1m", {}).get("end") or ds_range["end"]
    avail_end = pd.Timestamp(raw_end)
    avail_end = avail_end.tz_localize("UTC") if avail_end.tzinfo is None else avail_end.tz_convert("UTC")
    end_ts = avail_end.floor("min")
    end_epoch = int(end_ts.timestamp())

    start_ts = pd.Timestamp(after_ts + 60, unit="s", tz="UTC")
    if start_ts >= end_ts:
        return [], end_epoch

    # Skip paid call if the entire requested window is inside CME closed hours
    if (end_ts - start_ts) <= pd.Timedelta(minutes=10) and _is_cme_closed(end_ts):
        return [], end_epoch

    # Safety cap: at most 5 days per poll
    max_start = end_ts - pd.Timedelta(days=5)
    if start_ts < max_start:
        start_ts = max_start

    store = client.timeseries.get_range(
        dataset="GLBX.MDP3",
        schema="ohlcv-1m",
        symbols=["ES.v.0"],
        stype_in="continuous",
        start=start_ts.isoformat(),
        end=end_ts.isoformat(),
    )
    df = store.to_df()
    if df.empty:
        return [], end_epoch

    df.index = pd.to_datetime(df.index, utc=True)
    df = df[df.index > pd.Timestamp(after_ts, unit="s", tz="UTC")].sort_index()
    df = df[~df.index.duplicated(keep="last")]

    bars = [
        {
            "t": int(ts.timestamp()),
            "o": round(float(r.open), 2),
            "h": round(float(r.high), 2),
            "l": round(float(r.low), 2),
            "c": round(float(r.close), 2),
            "v": int(r.volume),
        }
        for ts, r in df.iterrows()
    ]
    return bars, end_epoch


def _fetch_news_sync() -> dict:
    """Fetch Level 3 (High Impact) economic calendar events from public JSON feeds."""
    events: list[dict] = []
    seen: set[str] = set()

    for url in NEWS_FEEDS:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "TradingDesk/1.0"})
            with urllib.request.urlopen(req, timeout=8) as r:
                raw = json.loads(r.read().decode("utf-8"))
        except Exception:
            continue

        if not isinstance(raw, list):
            continue
        for item in raw:
            if item.get("impact") != "High":
                continue
            title = item.get("title")
            date_str = item.get("date")
            if not title or not date_str:
                continue
            country = item.get("country") or "USD"
            key = f"{date_str}|{country}|{title}"
            if key in seen:
                continue
            seen.add(key)
            try:
                ts = int(datetime.fromisoformat(date_str).timestamp())
            except Exception:
                continue
            events.append(
                {
                    "title": title,
                    "country": country,
                    "date": date_str,
                    "ts": ts,
                    "impact": 3,
                    "forecast": item.get("forecast") or "",
                    "previous": item.get("previous") or "",
                }
            )

    events.sort(key=lambda e: e["ts"])
    return {
        "ok": True,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "events": events,
    }


def create_app() -> web.Application:
    app = web.Application(middlewares=[no_cache_middleware])
    poll_lock = asyncio.Lock()
    news_cache = {"ts": 0.0, "payload": None}

    # Cumulative in-memory buffer so reloads/multiple tabs never re-pay for fetched bars
    mem = {
        "bars": [],         # sorted list of dicts {t,o,h,l,c,v}
        "first_bar_ts": 0,  # lowest bar timestamp stored in mem["bars"]
        "last_bar_ts": 0,   # highest bar timestamp stored in mem["bars"]
        "last_check": 0.0,  # monotonic time of last upstream check
        "avail_end": 0,
    }

    async def handle_index(_request: web.Request) -> web.FileResponse:
        return web.FileResponse(PUBLIC_DIR / "index.html")

    async def handle_poll(request: web.Request) -> web.Response:
        since_str = request.rel_url.query.get("since", "")
        if not since_str.isdigit():
            return web.json_response({"ok": False, "error": "Invalid `since`"}, status=400)
        since_ts = int(since_str)

        async with poll_lock:
            now = time.monotonic()
            need_backfill = mem["first_bar_ts"] > 0 and since_ts < (mem["first_bar_ts"] - 60)
            need_upstream = need_backfill or (now - mem["last_check"]) >= POLL_MIN_INTERVAL

            if need_upstream:
                fetch_after = since_ts if (need_backfill or mem["last_bar_ts"] == 0) else max(since_ts, mem["last_bar_ts"])
                try:
                    api_key = load_api_key()
                    new_bars, avail_end = await asyncio.to_thread(_fetch_delta_sync, api_key, fetch_after)
                    mem["last_check"] = time.monotonic()
                    mem["avail_end"] = avail_end
                    if new_bars:
                        by_ts = {b["t"]: b for b in mem["bars"]}
                        for b in new_bars:
                            by_ts[b["t"]] = b
                        merged = [by_ts[k] for k in sorted(by_ts.keys())]
                        if len(merged) > 7500:
                            merged = merged[-7500:]
                        mem["bars"] = merged
                        mem["first_bar_ts"] = merged[0]["t"]
                        mem["last_bar_ts"] = merged[-1]["t"]
                except Exception as exc:
                    print(f"[poll error] {exc}", file=sys.stderr)
                    return web.json_response({"ok": False, "error": "실시간 데이터 조회 중 오류가 발생했습니다."}, status=500)

            out_bars = [b for b in mem["bars"] if b["t"] > since_ts]
            return web.json_response({"ok": True, "bars": out_bars, "avail_end": mem["avail_end"]})

    async def handle_news(_request: web.Request) -> web.Response:
        now = time.monotonic()
        if news_cache["payload"] is not None and (now - news_cache["ts"]) < NEWS_CACHE_TTL:
            return web.json_response(news_cache["payload"])
        try:
            payload = await asyncio.to_thread(_fetch_news_sync)
            news_cache["ts"] = time.monotonic()
            news_cache["payload"] = payload
            return web.json_response(payload)
        except Exception as exc:
            print(f"[news error] {exc}", file=sys.stderr)
            return web.json_response({"ok": False, "error": "뉴스 데이터를 불러오지 못했습니다.", "events": []}, status=502)

    app.router.add_get("/", handle_index)
    app.router.add_get("/api/poll", handle_poll)
    app.router.add_get("/api/news", handle_news)
    app.router.add_static("/", PUBLIC_DIR, show_index=False)
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Cost-minimized local server with 1m auto-poll")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    app = create_app()
    print(f"Serving public/ + cost-minimized /api/poll at http://{args.host}:{args.port}")
    web.run_app(app, host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
