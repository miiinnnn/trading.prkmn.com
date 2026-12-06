/**
 * Vercel Serverless Function: GET /api/poll?since=<unix_sec>
 * Cost-minimized 1-minute ES continuous tail poller using Databento Historical HTTP API.
 *
 * Requires Vercel Environment Variable:
 *   DATABENTO_API_KEY
 *
 * Cost safeguards:
 *  - Free metadata.get_dataset_range check before any paid timeseries call
 *  - Skips CME closed hours (Fri 17:00 ET -> Sun 18:00 ET, daily 17:00-18:00 ET)
 *  - Single continuous symbol (ES.v.0) -> ~0.0000365 USD per 1m bar call
 *  - In-memory warm-instance tail buffer + 60s Vercel Edge CDN cache (s-maxage=60)
 */

const DATASET = "GLBX.MDP3";
const BASE_URL = "https://hist.databento.com/v0";
const MIN_POLL_INTERVAL_MS = 55_000;

let lastPollMs = 0;
let lastAvailEndSec = 0;
let tailStartSec = 0;
let tailBars = []; // [{ t, o, h, l, c, v }]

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
  // Databento JSON prices are fixed-point int64 scaled by 1e9 (unless already float)
  const val = Math.abs(n) > 1e8 ? n / 1e9 : n;
  return Math.round(val * 100) / 100;
}

function parseTsSec(raw) {
  const s = String(raw);
  if (s.length >= 16) return Math.floor(Number(BigInt(s) / 1000000000n));
  return Math.floor(Number(s));
}

function mergeTailBars(newBars) {
  if (newBars.length === 0) return;
  const byTs = new Map();
  for (const b of tailBars) byTs.set(b.t, b);
  for (const b of newBars) byTs.set(b.t, b);
  tailBars = [...byTs.values()].sort((a, b) => a.t - b.t);
  if (tailBars.length > 7500) {
    tailBars = tailBars.slice(tailBars.length - 7500);
    tailStartSec = tailBars[0].t;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=30");

  const apiKey = (process.env.DATABENTO_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(200).json({
      ok: false,
      error: "DATABENTO_API_KEY not configured on Vercel",
      bars: [],
    });
  }

  const since = parseInt(req.query && req.query.since ? req.query.since : "0", 10);
  if (!Number.isFinite(since) || since <= 0) {
    return res.status(200).json({ ok: true, bars: [] });
  }

  if (isCmeClosedNow()) {
    return res.status(200).json({
      ok: true,
      skipped: "cme_closed",
      bars: tailBars.filter((b) => b.t > since),
    });
  }

  const nowMs = Date.now();
  const haveBufferedSince = tailStartSec > 0 && since >= tailStartSec - 60;
  if (nowMs - lastPollMs < MIN_POLL_INTERVAL_MS && haveBufferedSince) {
    return res.status(200).json({
      ok: true,
      cached: true,
      bars: tailBars.filter((b) => b.t > since),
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
        error: `Databento range HTTP ${rangeRes.status}`,
        bars: tailBars.filter((b) => b.t > since),
      });
    }
    const rangeJson = await rangeRes.json();
    const availEndIso =
      (rangeJson.schema &&
        rangeJson.schema["ohlcv-1m"] &&
        rangeJson.schema["ohlcv-1m"].end) ||
      rangeJson.end;
    const availEndSec = Math.floor(Date.parse(availEndIso) / 1000);
    lastPollMs = nowMs;

    if (!Number.isFinite(availEndSec) || availEndSec <= since) {
      return res.status(200).json({
        ok: true,
        upToDate: true,
        bars: tailBars.filter((b) => b.t > since),
      });
    }

    // Determine minimal start time to fetch
    let fetchStartSec;
    if (tailBars.length > 0 && since >= tailStartSec - 60) {
      fetchStartSec = Math.max(since + 60, tailBars[tailBars.length - 1].t + 60);
    } else {
      // Cap catch-up window to 5 days (120h) to bridge weekends/holidays safely
      fetchStartSec = Math.max(since + 60, availEndSec - 120 * 3600);
    }

    if (fetchStartSec >= availEndSec) {
      return res.status(200).json({
        ok: true,
        cached: true,
        bars: tailBars.filter((b) => b.t > since),
      });
    }

    // 2. Fetch continuous ES.v.0 1m bars in NDJSON
    const body = new URLSearchParams({
      dataset: DATASET,
      symbols: "ES.v.0",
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
        error: `Databento timeseries HTTP ${dataRes.status}`,
        bars: tailBars.filter((b) => b.t > since),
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

    if (tailStartSec === 0 || fetchStartSec < tailStartSec) {
      tailStartSec = fetchStartSec;
    }
    lastAvailEndSec = availEndSec;
    mergeTailBars(fresh);

    return res.status(200).json({
      ok: true,
      fetched: fresh.length,
      availEnd: availEndIso,
      bars: tailBars.filter((b) => b.t > since),
    });
  } catch (_) {
    return res.status(200).json({
      ok: false,
      error: "데이터 조회 중 일시적인 오류가 발생했습니다.",
      bars: tailBars.filter((b) => b.t > since),
    });
  }
};
