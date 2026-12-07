/**
 * Vercel Serverless Function: GET /api/poll?symbol=NQ|ES&since=<unix_sec>
 * Cost-minimized 1-minute NQ & ES continuous tail poller using Databento Historical HTTP API.
 *
 * Requires Vercel Environment Variable:
 *   DATABENTO_API_KEY
 *
 * Cost safeguards:
 *  - Free metadata.get_dataset_range check before any paid timeseries call
 *  - Skips CME closed hours (Fri 17:00 ET -> Sun 18:00 ET, daily 17:00-18:00 ET)
 *  - Single continuous symbol (NQ.v.0 / ES.v.0) -> ~0.0000365 USD per 1m bar call
 *  - Isolated per-symbol in-memory warm-instance tail buffers + 60s Vercel Edge CDN cache
 */

const DATASET = "GLBX.MDP3";
const BASE_URL = "https://hist.databento.com/v0";
const MIN_POLL_INTERVAL_MS = 55_000;
const ALLOWED_SYMBOLS = new Set(["NQ", "ES"]);

const STATE = {
  NQ: { lastPollMs: 0, lastAvailEndSec: 0, tailStartSec: 0, tailBars: [] },
  ES: { lastPollMs: 0, lastAvailEndSec: 0, tailStartSec: 0, tailBars: [] },
};

function getAuthHeader(apiKey) {
  return "Basic " + Buffer.from(`${apiKey}:`).toString("base64");
}

function isCmeClosedNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const wd = map.weekday; // Sun, Mon, ..., Sat
  const mins = (parseInt(map.hour, 10) % 24) * 60 + parseInt(map.minute, 10);
  if (wd === "Sat") return true;
  if (wd === "Fri" && mins >= 17 * 60) return true;
  if (wd === "Sun" && mins < 18 * 60) return true;
  if (mins >= 17 * 60 && mins < 18 * 60) return true;
  return false;
}

function parsePrice(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  const val = Math.abs(n) > 1e8 ? n / 1e9 : n;
  return Math.round(val * 100) / 100;
}

function parseTsSec(raw) {
  const s = String(raw);
  if (s.length >= 16) return Math.floor(Number(BigInt(s) / 1000000000n));
  return Math.floor(Number(s));
}

function haveBufferedSinceCheck(buf, since) {
  return (
    buf.tailStartSec > 0 &&
    since >= buf.tailStartSec - 60 &&
    buf.tailBars.length > 0 &&
    buf.tailBars[buf.tailBars.length - 1].t >= buf.lastAvailEndSec - 60
  );
}

function mergeTailBars(buf, newBars) {
  if (newBars.length === 0) return;
  const byTs = new Map();
  for (const b of buf.tailBars) byTs.set(b.t, b);
  for (const b of newBars) byTs.set(b.t, b);
  buf.tailBars = [...byTs.values()].sort((a, b) => a.t - b.t);
  if (buf.tailBars.length > 7500) {
    buf.tailBars = buf.tailBars.slice(buf.tailBars.length - 7500);
    buf.tailStartSec = buf.tailBars[0].t;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=30");

  const rawSym = String((req.query && req.query.symbol) || "NQ").toUpperCase();
  const sym = ALLOWED_SYMBOLS.has(rawSym) ? rawSym : "NQ";
  const buf = STATE[sym];

  const apiKey = (process.env.DATABENTO_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(200).json({
      ok: false,
      symbol: sym,
      error: "DATABENTO_API_KEY not configured on Vercel",
      bars: [],
    });
  }

  const since = parseInt(req.query && req.query.since ? req.query.since : "0", 10);
  if (!Number.isFinite(since) || since <= 0) {
    return res.status(200).json({ ok: true, symbol: sym, bars: [] });
  }

  const nowMs = Date.now();
  if (
    isCmeClosedNow() &&
    buf.lastAvailEndSec > 0 &&
    (since >= buf.lastAvailEndSec - 60 || haveBufferedSinceCheck(buf, since)) &&
    nowMs - buf.lastPollMs < 15 * 60_000
  ) {
    return res.status(200).json({
      ok: true,
      symbol: sym,
      skipped: "cme_closed",
      bars: buf.tailBars.filter((b) => b.t > since),
    });
  }

  const haveBufferedSince = buf.tailStartSec > 0 && since >= buf.tailStartSec - 60;
  if (nowMs - buf.lastPollMs < MIN_POLL_INTERVAL_MS && haveBufferedSince) {
    return res.status(200).json({
      ok: true,
      symbol: sym,
      cached: true,
      bars: buf.tailBars.filter((b) => b.t > since),
    });
  }

  const auth = getAuthHeader(apiKey);
  try {
    // 1. Free dataset range check
    const rangeRes = await fetch(
      `${BASE_URL}/metadata.get_dataset_range?dataset=${encodeURIComponent(DATASET)}`,
      { headers: { Authorization: auth } }
    );
    if (!rangeRes.ok) {
      return res.status(200).json({
        ok: false,
        symbol: sym,
        error: `Databento range HTTP ${rangeRes.status}`,
        bars: buf.tailBars.filter((b) => b.t > since),
      });
    }
    const rangeJson = await rangeRes.json();
    const availEndIso =
      (rangeJson.schema &&
        rangeJson.schema["ohlcv-1m"] &&
        rangeJson.schema["ohlcv-1m"].end) ||
      rangeJson.end;
    const availEndSec = Math.floor(Date.parse(availEndIso) / 1000);
    buf.lastPollMs = nowMs;
    if (Number.isFinite(availEndSec) && availEndSec > 0) {
      buf.lastAvailEndSec = availEndSec;
    }

    if (!Number.isFinite(availEndSec) || availEndSec <= since) {
      return res.status(200).json({
        ok: true,
        symbol: sym,
        upToDate: true,
        bars: buf.tailBars.filter((b) => b.t > since),
      });
    }

    let fetchStartSec;
    if (buf.tailBars.length > 0 && since >= buf.tailStartSec - 60) {
      fetchStartSec = Math.max(since + 60, buf.tailBars[buf.tailBars.length - 1].t + 60);
    } else {
      // Cap catch-up window to 5 days (120h) to bridge weekends/holidays safely
      fetchStartSec = Math.max(since + 60, availEndSec - 120 * 3600);
    }

    if (fetchStartSec >= availEndSec) {
      return res.status(200).json({
        ok: true,
        symbol: sym,
        cached: true,
        bars: buf.tailBars.filter((b) => b.t > since),
      });
    }

    // 2. Fetch continuous <SYM>.v.0 1m bars in NDJSON
    const body = new URLSearchParams({
      dataset: DATASET,
      symbols: `${sym}.v.0`,
      stype_in: "continuous",
      schema: "ohlcv-1m",
      encoding: "json",
      start: new Date(fetchStartSec * 1000).toISOString(),
      end: availEndIso,
    });

    const dataRes = await fetch(`${BASE_URL}/timeseries.get_range`, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });

    if (!dataRes.ok) {
      return res.status(200).json({
        ok: false,
        symbol: sym,
        error: `Databento timeseries HTTP ${dataRes.status}`,
        bars: buf.tailBars.filter((b) => b.t > since),
      });
    }

    const ndjson = await dataRes.text();
    const fresh = [];
    for (const line of ndjson.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec;
      try {
        rec = JSON.parse(trimmed);
      } catch (_) {
        continue;
      }
      const tsRaw = rec.hd && rec.hd.ts_event ? rec.hd.ts_event : rec.ts_event;
      if (!tsRaw) continue;
      const t = parseTsSec(tsRaw);
      if (!Number.isFinite(t) || t <= 0) continue;
      fresh.push({
        t,
        o: parsePrice(rec.open),
        h: parsePrice(rec.high),
        l: parsePrice(rec.low),
        c: parsePrice(rec.close),
        v: Number(rec.volume) || 0,
      });
    }

    if (buf.tailStartSec === 0 || fetchStartSec < buf.tailStartSec) {
      buf.tailStartSec = fetchStartSec;
    }
    buf.lastAvailEndSec = availEndSec;
    mergeTailBars(buf, fresh);

    return res.status(200).json({
      ok: true,
      symbol: sym,
      fetched: fresh.length,
      availEnd: availEndIso,
      bars: buf.tailBars.filter((b) => b.t > since),
    });
  } catch (_) {
    return res.status(200).json({
      ok: false,
      symbol: sym,
      error: "데이터 조회 중 일시적인 오류가 발생했습니다.",
      bars: buf.tailBars.filter((b) => b.t > since),
    });
  }
};
