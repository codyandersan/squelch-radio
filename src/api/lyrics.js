/**
 * Client-side plain-text lyrics fetcher with TTL caching and Worker -> LRCLIB direct fallback.
 */

import { CONFIG } from '../config.js';
import { createTtlCache } from '../utils/storage.js';
import { normalizeForCompare } from '../utils/textClean.js';

const lyricsCache = createTtlCache('signal_lyrics_cache_v1', {
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  maxEntries: 200,
});

function stripLrcTimestamps(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '')
    .replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '')
    .replace(/^\[(?:ar|ti|al|by|offset|id|hash|sign|qq|total|re|ve):[^\]]*\]\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildLyricsCacheKey(artist, title) {
  return `${normalizeForCompare(artist)}::${normalizeForCompare(title)}`;
}

async function fetchDirectLrclibFallback({ artist, title, album, durationSec }, signal) {
  const params = new URLSearchParams({
    artist_name: artist || '',
    track_name: title || '',
  });
  if (album) params.set('album_name', album);
  if (durationSec > 0) params.set('duration', String(Math.round(durationSec)));

  try {
    const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
      signal,
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.instrumental && !data.plainLyrics && !data.syncedLyrics) {
        return { ok: true, found: true, instrumental: true, lyrics: '', source: 'LRCLIB' };
      }
      const text = stripLrcTimestamps(data?.plainLyrics || data?.syncedLyrics || '');
      if (text.length >= 20) {
        return { ok: true, found: true, instrumental: false, lyrics: text, source: 'LRCLIB' };
      }
    }
  } catch {
    // Fall through to not-found/error
  }

  return null;
}

export async function fetchTrackLyrics(
  { artist = '', title = '', album = '', durationSec = 0, appleTrackId = '' } = {},
  { signal, bypassCache = false } = {},
) {
  const cleanArtist = String(artist || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return { ok: false, found: false, instrumental: false, lyrics: '', source: null };
  }

  const cacheKey = buildLyricsCacheKey(cleanArtist, cleanTitle);
  if (!bypassCache) {
    const cached = lyricsCache.get(cacheKey);
    if (cached && (cached.found || cached.notFound)) {
      return cached;
    }
  }

  const params = new URLSearchParams({
    artist: cleanArtist,
    title: cleanTitle,
  });
  if (album) params.set('album', album);
  if (durationSec > 0) params.set('duration', String(Math.round(durationSec)));
  if (appleTrackId) params.set('appleTrackId', String(appleTrackId));

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), 16_000);

  try {
    const res = await fetch(`${CONFIG.workerBaseUrl}/api/lyrics?${params.toString()}`, {
      signal: controller.signal,
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.found) {
        const entry = {
          ok: true,
          found: true,
          instrumental: Boolean(data.instrumental),
          lyrics: String(data.lyrics || ''),
          source: data.source || 'LRCLIB',
          tried: Array.isArray(data.tried) ? data.tried : [],
        };
        lyricsCache.set(cacheKey, entry);
        return entry;
      }
      const miss = {
        ok: true,
        found: false,
        notFound: true,
        instrumental: false,
        lyrics: '',
        source: null,
        tried: Array.isArray(data?.tried) ? data.tried : [],
      };
      lyricsCache.set(cacheKey, miss);
      return miss;
    }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, found: false, instrumental: false, lyrics: '', source: null };
    }
    // Worker unreachable -> try direct browser LRCLIB fallback
    const direct = await fetchDirectLrclibFallback(
      { artist: cleanArtist, title: cleanTitle, album, durationSec },
      controller.signal,
    );
    if (direct?.found) {
      lyricsCache.set(cacheKey, direct);
      return direct;
    }
    return { ok: false, found: false, instrumental: false, lyrics: '', source: null, error: String(err?.message || 'Lyrics unavailable') };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  return { ok: false, found: false, instrumental: false, lyrics: '', source: null, error: 'Lyrics service error' };
}
