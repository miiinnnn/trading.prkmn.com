/**
 * Vercel Serverless Function: GET /api/news
 * Fetches Level 3 (High Impact) economic calendar events from public Faireconomy JSON feeds.
 */

const FEEDS = [
  "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
  "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
];

module.exports = async function handler(req, res) {
  try {
    const results = await Promise.allSettled(
      FEEDS.map(async (url) => {
        const r = await fetch(url, {
          headers: { "User-Agent": "TradingDesk/1.0" },
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
    );

    const events = [];
    const seen = new Set();

    for (const r of results) {
      if (r.status !== "fulfilled" || !Array.isArray(r.value)) continue;
      for (const item of r.value) {
        if (item.impact !== "High") continue;
        if (!item.title || !item.date) continue;
        const key = `${item.date}|${item.country || ""}|${item.title}`;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push({
          title: item.title,
          country: item.country || "USD",
          date: item.date,
          ts: Math.floor(Date.parse(item.date) / 1000),
          impact: 3,
          forecast: item.forecast || "",
          previous: item.previous || "",
        });
      }
    }

    events.sort((a, b) => a.ts - b.ts);

    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
    return res.status(200).json({
      ok: true,
      updatedAt: new Date().toISOString(),
      events,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : "뉴스 데이터를 불러오지 못했습니다.",
      events: [],
    });
  }
};
