# SQUELCH — Radio • Ads Not Included

A lightweight, installable PWA web radio player built with **Vanilla JS + Vite** and a single **Cloudflare Worker**, designed in a two-ink Swiss International Style / 1970s gig poster aesthetic. Zero ads, zero tracking, zero paid API keys, zero accounts.

## Architecture

- **Frontend (`src/`, Cloudflare Pages)**: Vanilla JS + Vite + lazy-loaded `hls.js`. Fetches stations directly from Radio Browser (`all.api.radio-browser.info/json/servers` with randomized failover), looks up album art directly via the CORS-friendly iTunes Search API (`600x600`), samples a contrast-clamped accent ink per song, and applies a dynamic SVG `<feColorMatrix>` duotone filter + halftone overlay.
- **Backend (`worker/`, Cloudflare Workers free tier)**:
  - `GET /api/now-playing?url=...` — Opens the stream with `Icy-MetaData: 1`, skips `icy-metaint` audio bytes, reads **one** metadata block, aborts immediately, and caches for ~12s at the Cloudflare edge.
  - `GET /api/stream?url=...` — Proxies `http://` audio streams over HTTPS so browsers don't block mixed content, verifying audio/playlist `Content-Type` headers.
  - `GET /api/artwork?artist=...&title=...` — Fallback artwork lookup via Deezer → MusicBrainz + Cover Art Archive (cached 24h) when iTunes has no match.
  - `GET /api/favicon?homepage=...` — Reads up to 64 KiB of a station's homepage to extract `apple-touch-icon` or `og:image` (cached 24h).
  - **Anti-open-proxy security**: Enforces `ALLOWED_ORIGINS`, blocks private/internal IPs (IPv4/IPv6/loopback/link-local/cloud metadata/numeric obfuscations), restricts schemes and ports, and applies strict byte/time limits.

## Local Development

```bash
# 1. Install frontend and Worker dependencies
npm install
npm --prefix worker install

# 2. Run unit tests (ICY parser, SSRF guard, mojibake/talk detection, deduping, contrast clamping)
npm test

# 3. Start the Cloudflare Worker locally on http://localhost:8787
npm --prefix worker run dev

# 4. In a second terminal, start the Vite frontend on http://localhost:5173
npm run dev
```

## Free Deployment (Cloudflare Workers + Cloudflare Pages)

### Step 1: Deploy the Cloudflare Worker

1. Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com).
2. Authenticate Wrangler locally:
   ```bash
   cd worker
   npx wrangler login
   ```
3. Deploy the Worker:
   ```bash
   npm run deploy
   ```
4. Copy the deployed Worker URL printed by Wrangler (for example `https://squelch-radio-worker.<your-subdomain>.workers.dev`).
5. Verify it responds:
   ```bash
   curl https://squelch-radio-worker.<your-subdomain>.workers.dev/api/health
   # -> {"ok":true,"service":"squelch-radio-worker"}
   ```

### Step 2: Deploy the Frontend to Cloudflare Pages

1. Push this repository to GitHub (or deploy directly via Wrangler).
2. In the Cloudflare Dashboard, go to **Workers & Pages → Create → Pages → Connect to Git**.
3. Configure the build:
   - **Framework preset**: `Vite`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
4. Under **Environment variables (Production)**, add:
   - `VITE_WORKER_URL` = `https://squelch-radio-worker.<your-subdomain>.workers.dev`
5. Click **Save and Deploy** and note your Pages URL (e.g. `https://squelch-radio.pages.dev`).

### Step 3: Lock Down `ALLOWED_ORIGINS`

1. Edit `worker/wrangler.toml` and set `ALLOWED_ORIGINS` to your exact Cloudflare Pages domain (plus `http://localhost:5173` if you still develop locally):
   ```toml
   ALLOWED_ORIGINS = "https://squelch-radio.pages.dev,http://localhost:5173"
   ```
2. Redeploy the Worker:
   ```bash
   npm --prefix worker run deploy
   ```

## Tunable Settings

All frontend knobs live in **`src/config.js`**:
- `polling.intervalMs` (default `15000` ms) and failure backoff multipliers
- `talkDetection.keywords` and `talkDetection.junkPatterns`
- `cache.artworkTtlMs`, `cache.faviconTtlMs`, `cache.directoryFacetsTtlMs`
- `palette.curatedInks`, `minLuminance`, `maxLuminance`, `minSaturation`
- `audio.stallTimeoutMs`, `maxReconnectAttempts`, `dataSaverMaxBitrate`
- `copy.*` (all poster microcopy states: `JUST TALKING`, `DEAD AIR`, `NO SIGNAL`, etc.)

Worker cache TTLs and timeouts live in **`worker/wrangler.toml`** (`ICY_CACHE_TTL`, `ARTWORK_CACHE_TTL`, `FAVICON_CACHE_TTL`, `ICY_TIMEOUT_MS`).

## Known Limitations

- **Stations without ICY or ID3 metadata**: Some broadcasters (especially public radio and certain AAC/HLS feeds) do not embed `icy-metaint` or HLS ID3 frames. The poller detects this on the first probe, stops polling that station to save Worker quota, and displays the clean station-only `ON AIR` poster view.
- **Cloudflare Workers CPU/Subrequest limits on `/api/stream`**: Streaming audio through a Worker works well on the free plan because Cloudflare streams the response body without buffering, though very long uninterrupted multi-hour sessions on a proxied `http://` stream may occasionally reset and trigger the player's automatic reconnect. Direct `https://` streams bypass the Worker completely.
- **CORS on album art color sampling**: iTunes (`mzstatic.com`) and Deezer CDNs generally serve CORS-compatible artwork, but occasional third-party station favicons omit `Access-Control-Allow-Origin`. When canvas sampling is blocked, the app seamlessly falls back to a deterministic ink from the curated Swiss palette.
- **PWA Wake Alarm**: Web browsers suspend background tabs and closed PWAs, so the wake-to-station alarm requires the tab to remain open (for example on a bedside charger).

## Ideas for Next Steps

- **Cloudflare KV or R2 station logo cache**: Persist upgraded station favicons across edge PoPs beyond the 24-hour Cache API TTL.
- **Multi-station "Monitor Wall"**: Optional desktop grid showing live song titles across 4–6 pinned favourite stations.
- **OPML / M3U import & export**: Interoperate directly with Android players like Transistor and AntennaPod.
- **Keyboard-driven Quick Switcher (`Cmd/Ctrl+K`)**: Instant fuzzy jump across saved stations and recent history.
