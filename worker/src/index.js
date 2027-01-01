/**
 * SQUELCH — Cloudflare Worker
 * Routes:
 *   GET /api/health
 *   GET /api/ai-status
 *   GET /api/classify?station=...&raw=...&tags=...&provider=auto|cloudflare|gemini|gemini-decisions&extract=0|1 (edge-cached 7d)
 *   GET /api/now-playing?url=<streamUrl>   (ICY single-block metadata, edge-cached ~12s)
 *   GET /api/stream?url=<httpStreamUrl>    (HTTPS audio proxy for http:// streams)
 *   GET /api/artwork?artist=...&title=...  (Deezer + MusicBrainz fallback, edge-cached 24h)
 *   GET /api/favicon?homepage=<url>        (apple-touch-icon / og:image lookup, edge-cached 24h)
 *   GET /api/track-links?artist=...&title=... (YouTube Music direct track lookup, edge-cached 7d)
 *   GET /api/lyrics?artist=...&title=...&album=...&duration=...&appleTrackId=... (multi-provider plain-text lyrics, edge-cached 7d)
 *   GET /api/liner-notes?station=...&artist=...&title=...&tags=...&provider=... (edge-cached 7d)
 *   GET /api/vibe-match?q=...&provider=... (natural-language vibe filter matcher, edge-cached 24h)
 *   POST /api/listenbrainz/validate        (ListenBrainz token validation, no-store)
 *   POST /api/listenbrainz/submit          (ListenBrainz submit-listens proxy, no-store)
 *   GET /api/badge/<uuid>.svg              (open live SVG pill badge, edge-cached 30s)
 *   GET /og/station/<uuid>                 (open 1200x630 live SVG OG card, edge-cached 60s)
 */

import { buildCorsHeaders, fetchWithValidatedRedirects, isOriginAllowed, validateTargetUrl } from './security.js';
import { fetchIcyMetadata } from './icy.js';
import { lookupFallbackArtwork } from './artworkProxy.js';
import { fetchStationIcon } from './faviconProxy.js';
import { classifyWithAi, getAiStatus } from './aiClassify.js';
import { submitListenBrainzListens, validateListenBrainzToken } from './listenbrainz.js';
import { lookupTrackLyrics } from './lyrics.js';
import {
  UUID_RE,
  fetchStationByUuidForEdge,
  generateLinerNotes,
  lookupYoutubeMusicTrack,
  matchVibeQuery,
  parseEdgeBroadcastTitle,
  renderLiveBadgeSvg,
  renderLiveOgSvg,
  sanitizeHex,
} from './edgeExtras.js';

function safeDecodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function normalizeProvider(raw, { allowDecisions = false } = {}) {
  const p = String(raw || '').trim().toLowerCase();
  if (allowDecisions && p === 'gemini-decisions') return p;
  return p === 'cloudflare' || p === 'gemini' || p === 'auto' ? p : 'auto';
}

function svgResponse(svg, status, corsHeaders, cacheSeconds = 0) {
  const headers = new Headers(corsHeaders);
  headers.set('Content-Type', 'image/svg+xml; charset=utf-8');
  if (cacheSeconds > 0) {
    headers.set('Cache-Control', `public, max-age=${cacheSeconds}`);
  } else {
    headers.set('Cache-Control', 'no-store');
  }
  return new Response(svg, { status, headers });
}

const MAX_HLS_PLAYLIST_BYTES = 512 * 1024;

function normalizeStreamContentType(rawContentType, finalUrl) {
  const ct = String(rawContentType || '').trim();
  const baseCt = ct.split(';')[0].trim().toLowerCase();
  if (baseCt && baseCt !== 'application/octet-stream') {
    return ct;
  }

  let pathname = '';
  try {
    pathname = new URL(finalUrl).pathname.toLowerCase();
  } catch {
    pathname = '';
  }

  if (pathname.endsWith('.aac') || pathname.endsWith('.aacp')) return 'audio/aac';
  if (pathname.endsWith('.ogg') || pathname.endsWith('.opus')) return 'audio/ogg';
  if (pathname.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';

  return baseCt ? ct : 'audio/mpeg';
}

function isHlsPlaylist(contentType, finalUrl) {
  if (String(contentType || '').toLowerCase().includes('mpegurl')) {
    return true;
  }
  try {
    return new URL(finalUrl).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

function toProxiedStreamUrl(rawUri, baseUrl, workerOrigin) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return rawUri;
  let resolved;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return rawUri;
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return rawUri;
  }
  return `${workerOrigin}/api/stream?url=${encodeURIComponent(resolved.href)}`;
}

function rewriteHlsPlaylist(playlistText, baseUrl, workerOrigin) {
  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (/^#EXT-X-(?:KEY|MAP|MEDIA):/i.test(trimmed)) {
          return line.replace(/URI="([^"]*)"/gi, (_match, uri) => (
            `URI="${toProxiedStreamUrl(uri, baseUrl, workerOrigin)}"`
          ));
        }
        return line;
      }
      return toProxiedStreamUrl(trimmed, baseUrl, workerOrigin);
    })
    .join('\n');
}

async function readTextWithLimit(response, maxBytes) {
  const contentLength = parseInt(response.headers.get('content-length') || '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    response.body?.cancel?.();
    return { ok: false, error: 'Playlist exceeds maximum size' };
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) {
      return { ok: false, error: 'Playlist exceeds maximum size' };
    }
    return { ok: true, text };
  }

  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, error: 'Playlist exceeds maximum size' };
      }
      chunks.push(value);
    }
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Stream connection timed out' : 'Failed to read playlist' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}

function jsonResponse(payload, status, corsHeaders, cacheSeconds = 0) {
  const headers = new Headers(corsHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (cacheSeconds > 0) {
    headers.set('Cache-Control', `public, max-age=${cacheSeconds}`);
  } else {
    headers.set('Cache-Control', 'no-store');
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

const LISTENBRAINZ_POST_ROUTES = new Set([
  '/api/listenbrainz/validate',
  '/api/listenbrainz/submit',
]);

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin, env);

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === 'POST') {
      if (!LISTENBRAINZ_POST_ROUTES.has(url.pathname)) {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
      }
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
    }

    // Health check is open so deployment verification works via curl/browser
    if (url.pathname === '/api/health') {
      return jsonResponse(
        {
          ok: true,
          service: 'squelch-radio-worker',
          version: '1.1',
          ai: {
            cloudflare: Boolean(env.AI),
            gemini: Boolean(env.GEMINI_API_KEY),
          },
        },
        200,
        corsHeaders,
      );
    }

    const cache = caches.default;

    // Open embeddable live SVG badge: GET /api/badge/<uuid>.svg (no Origin check)
    const badgeMatch = url.pathname.match(/^\/api\/badge\/([^/]+)\.svg$/);
    if (badgeMatch) {
      const uuid = safeDecodeParam(badgeMatch[1]);
      if (!uuid || !UUID_RE.test(uuid)) {
        return svgResponse(
          renderLiveBadgeSvg({ stationName: 'SQUELCH', trackText: 'INVALID STATION ID' }),
          400,
          corsHeaders,
          0,
        );
      }

      const accentHex = sanitizeHex(url.searchParams.get('accent') || '#46ABA0');
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/badge?u=${encodeURIComponent(uuid.toLowerCase())}&a=${encodeURIComponent(accentHex)}`,
      );
      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const station = await fetchStationByUuidForEdge(uuid, 4500);
      if (!station) {
        return svgResponse(
          renderLiveBadgeSvg({ stationName: 'SQUELCH', trackText: 'STATION NOT FOUND', accentHex }),
          404,
          corsHeaders,
          0,
        );
      }
      let rawTitle = '';
      const streamUrl = station?.url_resolved || station?.url || '';
      if (streamUrl) {
        const check = validateTargetUrl(streamUrl, { allowedSchemes: ['http:', 'https:'] });
        if (check.ok) {
          try {
            const icy = await fetchIcyMetadata(check.url.href, 3500);
            if (icy?.ok && icy.rawTitle) rawTitle = icy.rawTitle;
          } catch {
            // Best-effort metadata; fall back to station name only
          }
        }
      }

      const parsedTrack = parseEdgeBroadcastTitle(rawTitle);
      const svg = renderLiveBadgeSvg({
        stationName: station.name || 'SQUELCH RADIO',
        trackText: parsedTrack.displayText,
        accentHex,
      });
      const response = svgResponse(svg, 200, corsHeaders, 30);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // Open live SVG OG poster card: GET /og/station/<uuid> (no Origin check)
    const ogMatch = url.pathname.match(/^\/og\/station\/([^/]+)$/);
    if (ogMatch) {
      const uuid = safeDecodeParam(ogMatch[1]);
      if (!uuid || !UUID_RE.test(uuid)) {
        return svgResponse(
          renderLiveOgSvg({ stationName: 'SQUELCH RADIO', trackTitle: 'STATION NOT FOUND', metaLine: 'INVALID UUID' }),
          400,
          corsHeaders,
          0,
        );
      }

      const accentHex = sanitizeHex(url.searchParams.get('accent') || '#46ABA0');
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/og?u=${encodeURIComponent(uuid.toLowerCase())}&a=${encodeURIComponent(accentHex)}`,
      );
      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const station = await fetchStationByUuidForEdge(uuid, 4500);
      if (!station) {
        return svgResponse(
          renderLiveOgSvg({ stationName: 'SQUELCH RADIO', trackTitle: 'STATION NOT FOUND', metaLine: 'UNKNOWN STATION', accentHex }),
          404,
          corsHeaders,
          0,
        );
      }
      let rawTitle = '';
      const streamUrl = station?.url_resolved || station?.url || '';
      if (streamUrl) {
        const check = validateTargetUrl(streamUrl, { allowedSchemes: ['http:', 'https:'] });
        if (check.ok) {
          try {
            const icy = await fetchIcyMetadata(check.url.href, 3500);
            if (icy?.ok && icy.rawTitle) rawTitle = icy.rawTitle;
          } catch {
            // Best-effort metadata; fall back to station details
          }
        }
      }

      const { trackArtist, trackTitle } = parseEdgeBroadcastTitle(rawTitle);
      const metaParts = [
        station.countrycode || station.country || '',
        station.codec ? String(station.codec).toUpperCase() : '',
        station.bitrate ? `${station.bitrate} KBPS` : '',
      ].filter(Boolean);

      const svg = renderLiveOgSvg({
        stationName: station.name || 'SQUELCH RADIO',
        trackTitle,
        trackArtist,
        metaLine: metaParts.join(' · ') || 'LIVE GLOBAL RADIO',
        accentHex,
      });
      const response = svgResponse(svg, 200, corsHeaders, 60);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // Enforce origin restriction on all proxy routes
    const refererOrigin = (() => {
      const ref = request.headers.get('Referer');
      if (!ref) return '';
      try {
        return new URL(ref).origin;
      } catch {
        return '';
      }
    })();

    const effectiveOrigin = origin || refererOrigin;
    const isStreamRoute = url.pathname === '/api/stream';
    if (effectiveOrigin ? !isOriginAllowed(effectiveOrigin, env) : !isStreamRoute) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, corsHeaders);
    }

    // 0a. AI Provider Status (never exposes keys)
    if (url.pathname === '/api/ai-status') {
      return jsonResponse(getAiStatus(env), 200, corsHeaders, 30);
    }

    // 0b. AI Metadata Classifier (edge-cached 7 days by normalized station + rawTitle + provider)
    if (url.pathname === '/api/classify') {
      const rawTitle = (url.searchParams.get('raw') || '').trim().slice(0, 140);
      const station = (url.searchParams.get('station') || '').trim().slice(0, 80);
      const tags = (url.searchParams.get('tags') || '').trim().slice(0, 80);
      const icyName = (url.searchParams.get('icy') || '').trim().slice(0, 60);
      const provider = normalizeProvider(url.searchParams.get('provider'), { allowDecisions: true });
      const needsExtraction = url.searchParams.get('extract') === '1';

      if (rawTitle.length < 3) {
        return jsonResponse({ ok: false, error: 'Title too short' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.AI_CACHE_TTL || '604800', 10); // 7 days
      const timeoutMs = parseInt(env.AI_TIMEOUT_MS || '12000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/ai?v=2&p=${encodeURIComponent(provider)}&e=${needsExtraction ? '1' : '0'}&s=${encodeURIComponent(station.toLowerCase())}&t=${encodeURIComponent(tags.toLowerCase())}&i=${encodeURIComponent(icyName.toLowerCase())}&r=${encodeURIComponent(rawTitle.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await classifyWithAi(
        { station, tags, icyName, rawTitle, provider, needsExtraction },
        env,
        timeoutMs,
      );
      const response = jsonResponse(result, result.ok ? 200 : 503, corsHeaders, result.ok ? ttl : 0);
      if (result.ok) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    }

    // 1. ICY Now-Playing metadata
    if (url.pathname === '/api/now-playing') {
      const target = url.searchParams.get('url');
      const check = validateTargetUrl(target);
      if (!check.ok) {
        return jsonResponse({ error: check.error }, 400, corsHeaders);
      }

      const ttl = parseInt(env.ICY_CACHE_TTL || '12', 10);
      const timeoutMs = parseInt(env.ICY_TIMEOUT_MS || '6000', 10);
      const cacheKey = new Request(`https://cache.signal-radio.internal/icy?u=${encodeURIComponent(check.url.href)}`);

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const data = await fetchIcyMetadata(check.url.href, timeoutMs);
      const status = data.ok ? 200 : 502;
      const response = jsonResponse(
        { ...data, fetchedAt: Date.now() },
        status,
        corsHeaders,
        data.ok ? ttl : 10,
      );
      response.headers.set('X-Signal-Cache', 'MISS');

      if (data.ok) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    }

    // 2. Mixed-content audio stream proxy
    if (url.pathname === '/api/stream') {
      const target = url.searchParams.get('url');
      const check = validateTargetUrl(target, { allowedSchemes: ['http:', 'https:'] });
      if (!check.ok) {
        return jsonResponse({ error: check.error }, 400, corsHeaders);
      }

      const controller = new AbortController();
      const connectTimer = setTimeout(() => controller.abort(), 10000);

      try {
        const hopRes = await fetchWithValidatedRedirects(
          check.url.href,
          {
            method: 'GET',
            signal: controller.signal,
            headers: {
              'User-Agent': 'SquelchRadio/1.0 (https://github.com/codyandersan)',
              'Icy-MetaData': '0',
              Accept: 'audio/*, application/vnd.apple.mpegurl, application/x-mpegURL, */*',
            },
          },
          { allowedSchemes: ['http:', 'https:'] },
        );
        clearTimeout(connectTimer);

        if (!hopRes.ok) {
          return jsonResponse({ error: hopRes.error }, hopRes.status || 502, corsHeaders);
        }

        const upstream = hopRes.response;
        const finalUrl = hopRes.finalUrl || check.url.href;

        if (!upstream.ok || !upstream.body) {
          upstream.body?.cancel?.();
          return jsonResponse(
            { error: `Stream returned HTTP ${upstream.status}` },
            502,
            corsHeaders,
          );
        }

        const rawContentType = upstream.headers.get('content-type') || '';
        const ct = rawContentType.toLowerCase();
        const isAllowedMedia =
          ct.startsWith('audio/') ||
          ct.includes('mpegurl') ||
          ct.includes('ogg') ||
          ct.includes('aac') ||
          ct.includes('octet-stream') ||
          ct === '';

        if (!isAllowedMedia) {
          upstream.body.cancel();
          return jsonResponse({ error: `Refused non-audio content-type: ${ct}` }, 415, corsHeaders);
        }

        const normalizedContentType = normalizeStreamContentType(rawContentType, finalUrl);
        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', normalizedContentType);
        headers.set('Cache-Control', 'no-store');
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('X-Accel-Buffering', 'no');

        if (isHlsPlaylist(normalizedContentType, finalUrl)) {
          const playlistRes = await readTextWithLimit(upstream, MAX_HLS_PLAYLIST_BYTES);
          if (!playlistRes.ok) {
            return jsonResponse({ error: playlistRes.error }, 502, corsHeaders);
          }
          const rewritten = rewriteHlsPlaylist(playlistRes.text, finalUrl, url.origin);
          headers.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          return new Response(rewritten, { status: 200, headers });
        }

        return new Response(upstream.body, { status: 200, headers });
      } catch (err) {
        clearTimeout(connectTimer);
        return jsonResponse(
          { error: err?.name === 'AbortError' ? 'Stream connection timed out' : 'Stream unreachable' },
          502,
          corsHeaders,
        );
      }
    }

    // 3. Artwork fallback (Deezer -> MusicBrainz + CAA)
    if (url.pathname === '/api/artwork') {
      const artist = (url.searchParams.get('artist') || '').trim().slice(0, 140);
      const title = (url.searchParams.get('title') || '').trim().slice(0, 140);
      if (!title) {
        return jsonResponse({ error: 'Missing title parameter' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.ARTWORK_CACHE_TTL || '86400', 10);
      const timeoutMs = parseInt(env.API_TIMEOUT_MS || '5000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/art?v=2&a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await lookupFallbackArtwork(artist, title, timeoutMs);
      const response = jsonResponse(result, 200, corsHeaders, result.artworkUrl ? ttl : 3600);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 4. Station homepage high-res icon extractor
    if (url.pathname === '/api/favicon') {
      const homepage = url.searchParams.get('homepage');
      const check = validateTargetUrl(homepage);
      if (!check.ok) {
        return jsonResponse({ error: check.error }, 400, corsHeaders);
      }

      const ttl = parseInt(env.FAVICON_CACHE_TTL || '86400', 10);
      const timeoutMs = parseInt(env.FAVICON_TIMEOUT_MS || '5000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/fav?h=${encodeURIComponent(check.url.origin)}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await fetchStationIcon(check.url.href, timeoutMs);
      const response = jsonResponse(result, 200, corsHeaders, result.iconUrl ? ttl : 3600);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 5. Direct YouTube Music track link lookup (zero-key InnerTube Songs search, edge-cached 7d)
    if (url.pathname === '/api/track-links') {
      const artist = (url.searchParams.get('artist') || '').trim().slice(0, 120);
      const title = (url.searchParams.get('title') || '').trim().slice(0, 140);
      if (!artist || !title) {
        return jsonResponse({ ok: false, found: false, error: 'Missing artist or title' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.ARTWORK_CACHE_TTL || '604800', 10);
      const timeoutMs = parseInt(env.API_TIMEOUT_MS || '5000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/tlinks?v=2&a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await lookupYoutubeMusicTrack(artist, title, timeoutMs);
      const response = jsonResponse(result, 200, corsHeaders, result.found ? Math.max(ttl, 604800) : 3600);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 5b. Multi-provider plain-text lyrics waterfall (edge-cached 7d)
    if (url.pathname === '/api/lyrics') {
      const artist = (url.searchParams.get('artist') || '').trim().slice(0, 120);
      const title = (url.searchParams.get('title') || '').trim().slice(0, 140);
      const album = (url.searchParams.get('album') || '').trim().slice(0, 140);
      const durationSec = Math.max(0, parseInt(url.searchParams.get('duration') || '0', 10) || 0);
      const appleTrackId = (url.searchParams.get('appleTrackId') || '').trim().slice(0, 32);

      if (!title) {
        return jsonResponse({ ok: false, found: false, error: 'Missing title parameter' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.ARTWORK_CACHE_TTL || '604800', 10);
      const timeoutMs = parseInt(env.API_TIMEOUT_MS || '4500', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/lyrics?v=1&a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}&d=${durationSec}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await lookupTrackLyrics({ artist, title, album, durationSec, appleTrackId }, timeoutMs);
      const response = jsonResponse(result, 200, corsHeaders, result.found ? Math.max(ttl, 604800) : 3600);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 6. AI DJ liner notes (edge-cached 7 days)
    if (url.pathname === '/api/liner-notes') {
      const station = (url.searchParams.get('station') || '').trim().slice(0, 80);
      const artist = (url.searchParams.get('artist') || '').trim().slice(0, 100);
      const title = (url.searchParams.get('title') || '').trim().slice(0, 120);
      const tags = (url.searchParams.get('tags') || '').trim().slice(0, 100);
      const provider = normalizeProvider(url.searchParams.get('provider'));

      if (!title && !station) {
        return jsonResponse({ ok: false, error: 'Missing station or title parameter' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.AI_CACHE_TTL || '604800', 10); // 7 days
      const timeoutMs = parseInt(env.AI_TIMEOUT_MS || '10000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/liner?p=${encodeURIComponent(provider)}&s=${encodeURIComponent(station.toLowerCase())}&a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}&g=${encodeURIComponent(tags.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await generateLinerNotes({ station, artist, title, tags, provider }, env, timeoutMs);
      const response = jsonResponse(result, result.ok ? 200 : 503, corsHeaders, result.ok ? ttl : 0);
      if (result.ok) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    }

    // 7. AI natural-language vibe matcher (edge-cached 24 hours)
    if (url.pathname === '/api/vibe-match') {
      const query = (url.searchParams.get('q') || '').trim().slice(0, 180);
      const provider = normalizeProvider(url.searchParams.get('provider'));

      if (query.length < 2) {
        return jsonResponse({ ok: false, error: 'Query too short' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.VIBE_CACHE_TTL || '86400', 10); // 24 hours
      const timeoutMs = parseInt(env.AI_TIMEOUT_MS || '10000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/vibe?p=${encodeURIComponent(provider)}&q=${encodeURIComponent(query.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await matchVibeQuery({ query, provider }, env, timeoutMs);
      const response = jsonResponse(result, result.ok ? 200 : 503, corsHeaders, result.ok ? ttl : 0);
      if (result.ok) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
      return response;
    }

    // 8. ListenBrainz integration (zero-secret, gated by isOriginAllowed above)
    if (url.pathname === '/api/listenbrainz/validate') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
      }
      const body = await readJsonBody(request);
      if (!body || typeof body.token !== 'string' || !body.token.trim()) {
        return jsonResponse({ ok: false, valid: false, status: 400, error: 'Missing token' }, 400, corsHeaders);
      }
      const timeoutMs = parseInt(env.API_TIMEOUT_MS || '6000', 10);
      const result = await validateListenBrainzToken(body.token, Math.max(timeoutMs, 6000));
      return jsonResponse(result, result.ok ? 200 : result.status || 400, corsHeaders);
    }

    if (url.pathname === '/api/listenbrainz/submit') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
      }
      const body = await readJsonBody(request);
      if (!body) {
        return jsonResponse({ ok: false, invalidToken: false, status: 400, error: 'Invalid JSON body' }, 400, corsHeaders);
      }
      const timeoutMs = parseInt(env.API_TIMEOUT_MS || '8000', 10);
      const result = await submitListenBrainzListens(
        {
          token: body.token,
          listenType: body.listenType,
          payload: body.payload,
        },
        Math.max(timeoutMs, 8000),
      );
      return jsonResponse(result, result.ok ? 200 : result.status || 400, corsHeaders);
    }

    return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
  },
};
