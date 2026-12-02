# trading with PRKMN

Minimal NQ (E-mini Nasdaq-100 Futures) continuous chart viewer, previous-day Value Area pattern explorer, economic calendar, and Supabase-synced trading journal deployed on Vercel (`trading.prkmn.com`).

## Project Structure

```text
trading.prkmn.com/
├── public/                     # Static frontend deployed to Vercel
│   ├── index.html              # Main shell (Chart, Search, Trades, News, Option, Login)
│   ├── styles.css              # Dark UI theme & layout
│   ├── app.js                  # Lightweight Charts, MTF, SVP, Sessions, Search, Trades, Auth
│   ├── config.js               # Supabase public URL & Publishable key
│   ├── favicon.svg             # App icon
│   └── data/                   # Generated static binary chunks & indexes
│       ├── manifest.json       # Chunk index & B-ADJ rollover segments
│       ├── chunk_000.bin..NNN  # 28-byte lossless 1m OHLCV + 1h 20 EMA chunks
│       ├── htf_1h.bin          # 5y 1h bars (for 1h & 4h)
│       ├── htf_1d.bin          # 5y CME daily bars (for 1d, 1w, 1M)
│       └── va_patterns.json    # Previous-day VA touch & breakout session index
├── api/
│   └── news.js                 # Vercel Serverless Function (/api/news, high-impact calendar)
├── server/
│   └── local_server.py         # Local dev server (serves public/, /api/news, /api/poll)
├── scripts/
│   ├── preprocess_continuous.py # Build continuous B-ADJ parquet from raw Databento DBN
│   ├── update_latest.py        # Incremental Databento updater + full static rebuild
│   ├── export_static_chunks.py # Export 1m binary chunks + manifest.json
│   ├── export_htf.py           # Export htf_1h.bin & htf_1d.bin
│   └── build_va_patterns.py    # Build va_patterns.json
├── supabase/
│   └── schema.sql              # public.trades table, RLS policies, and GRANTs
├── .github/workflows/
│   └── manual-update.yml       # Manual GitHub Actions data update workflow
├── vercel.json                 # Vercel static output & cache headers
└── .gitignore                  # Excludes .env, *.zip, data/raw/, data/processed/
```

## Local Development

```bash
python server/local_server.py --host 127.0.0.1 --port 8080
```

## Manual Data Update

```bash
python scripts/update_latest.py
```
