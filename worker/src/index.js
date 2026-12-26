/**
 * SQUELCH — Cloudflare Worker
 * Routes:
 *   GET /api/health
 *   GET /api/ai-status
 *   GET /api/classify?station=...&raw=...&tags=...&provider=auto|cloudflare|gemini (edge-cached 7d)
 *   GET /api/now-playing?url=<streamUrl>   (ICY single-block metadata, edge-cached ~12s)
 *   GET /api/stream?url=<httpStreamUrl>    (HTTPS audio proxy for http:// streams)
 *   GET /api/artwork?artist=...&title=...  (Deezer + MusicBrainz fallback, edge-cached 24h)
 *   GET /api/favicon?homepage=<url>        (apple-touch-icon / og:image lookup, edge-cached 24h)
 */

import { buildCorsHeaders, isOriginAllowed, validateTargetUrl } from './security.js';
import { fetchIcyMetadata } from './icy.js';
import { lookupFallbackArtwork } from './artworkProxy.js';
import { fetchStationIcon } from './faviconProxy.js';
import { classifyWithAi, getAiStatus } from './aiClassify.js';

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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin, env);

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
    }

    // Health check is open so deployment verification works via curl/browser
    if (url.pathname === '/api/health') {
      return jsonResponse({ ok: true, service: 'squelch-radio-worker' }, 200, corsHeaders);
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

    const cache = caches.default;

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
      const provider = (url.searchParams.get('provider') || 'auto').trim().toLowerCase();

      if (rawTitle.length < 3) {
        return jsonResponse({ ok: false, error: 'Title too short' }, 400, corsHeaders);
      }

      const ttl = parseInt(env.AI_CACHE_TTL || '604800', 10); // 7 days
      const timeoutMs = parseInt(env.AI_TIMEOUT_MS || '12000', 10);
      const cacheKey = new Request(
        `https://cache.signal-radio.internal/ai?p=${encodeURIComponent(provider)}&s=${encodeURIComponent(station.toLowerCase())}&t=${encodeURIComponent(tags.toLowerCase())}&i=${encodeURIComponent(icyName.toLowerCase())}&r=${encodeURIComponent(rawTitle.toLowerCase())}`,
      );

      const cached = await cache.match(cacheKey);
      if (cached) {
        const res = new Response(cached.body, cached);
        corsHeaders.forEach((v, k) => res.headers.set(k, v));
        res.headers.set('X-Signal-Cache', 'HIT');
        return res;
      }

      const result = await classifyWithAi({ station, tags, icyName, rawTitle, provider }, env, timeoutMs);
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
        data.ok ? ttl : 0,
      );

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
        const MAX_REDIRECTS = 5;
        let currentUrl = check.url;
        let upstream = null;

        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          upstream = await fetch(currentUrl.href, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'User-Agent': 'SquelchRadio/1.0 (https://github.com/codyandersan)',
              Accept: 'audio/*, application/vnd.apple.mpegurl, application/x-mpegURL, */*',
            },
          });

          if ([301, 302, 303, 307, 308].includes(upstream.status)) {
            upstream.body?.cancel();
            if (hop === MAX_REDIRECTS) {
              clearTimeout(connectTimer);
              return jsonResponse({ error: 'Too many redirects' }, 502, corsHeaders);
            }
            const location = upstream.headers.get('Location');
            if (!location) {
              clearTimeout(connectTimer);
              return jsonResponse({ error: 'Redirect missing Location header' }, 502, corsHeaders);
            }
            let nextUrl;
            try {
              nextUrl = new URL(location, currentUrl.href).href;
            } catch {
              clearTimeout(connectTimer);
              return jsonResponse({ error: 'Invalid redirect URL' }, 502, corsHeaders);
            }
            const nextCheck = validateTargetUrl(nextUrl, { allowedSchemes: ['http:', 'https:'] });
            if (!nextCheck.ok) {
              clearTimeout(connectTimer);
              return jsonResponse({ error: `Blocked redirect: ${nextCheck.error}` }, 400, corsHeaders);
            }
            currentUrl = nextCheck.url;
            continue;
          }

          break;
        }
        clearTimeout(connectTimer);

        if (!upstream.ok || !upstream.body) {
          return jsonResponse(
            { error: `Stream returned HTTP ${upstream.status}` },
            502,
            corsHeaders,
          );
        }

        const ct = (upstream.headers.get('content-type') || '').toLowerCase();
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

        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
        headers.set('Cache-Control', 'no-store');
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
        `https://cache.signal-radio.internal/art?a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}`,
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

    return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
  },
};
