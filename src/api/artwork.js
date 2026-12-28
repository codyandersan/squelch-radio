/**
 * Artwork & station thumbnail resolution pipeline:
 * - Multi-pass iTunes Search API (full query -> primary artist + stripped title -> title-only)
 *   with split-artist verification so multi-artist Bollywood/regional tracks match reliably.
 * - Worker fallback (Deezer -> MusicBrainz + Cover Art Archive) + direct stream amgArtworkURL.
 * - Station thumbnail upgrade (CDN resize -> Worker homepage icon -> null so UI renders native Anton monogram).
 */

import { CONFIG } from '../config.js';
import { createTtlCache } from '../utils/storage.js';
import { normalizeForCompare, getStationInitials } from '../utils/textClean.js';

const artworkCache = createTtlCache('signal_artwork_cache_v4', {
  ttlMs: CONFIG.cache.artworkTtlMs,
  maxEntries: CONFIG.cache.artworkMaxEntries,
});

const faviconCache = createTtlCache('signal_favicon_cache_v1', {
  ttlMs: CONFIG.cache.faviconTtlMs,
  maxEntries: CONFIG.cache.faviconMaxEntries,
});

export function upgradeThumbnailUrl(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return '';
  let url = rawUrl.trim();
  url = url
    .replace(/contain\(\d+,\d+\)/gi, 'contain(360,360)')
    .replace(/([?&])(w|width)=\d+/gi, '$1$2=400')
    .replace(/([?&])(h|height)=\d+/gi, '$1$2=400')
    .replace(/([?&])size=\d+/gi, '$1size=400')
    .replace(/=s\d+(-c)?$/i, '=s400$1')
    .replace(/\/\d{2,3}x\d{2,3}(bb)?\.(jpg|jpeg|png|webp)/i, '/600x600$1.$2');
  return url;
}

/**
 * SVG data URL fallback (used only if an external <img> fails via onerror).
 * Primary fallback renders natively in HTML with Anton font.
 */
export function generateMonogramDataUrl(stationName) {
  const initials = getStationInitials(stationName);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
    <rect width="400" height="400" fill="#F5F5F5"/>
    <text x="200" y="264" text-anchor="middle" font-family="Impact, 'Arial Black', sans-serif" font-weight="900" font-size="196" fill="#000000" letter-spacing="4">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Split multi-artist credit strings ("Shashwat Sachdev, Jasmine Sandlas and Satinder Sartaaj")
 * into normalized individual artist names.
 */
export function splitArtists(artistStr) {
  if (!artistStr) return [];
  const tokens = artistStr
    .split(/\s*(?:,|&|\/|\band\b|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)
    .map((s) => normalizeForCompare(s))
    .filter(Boolean);
  const longTokens = tokens.filter((s) => s.length >= 3);
  if (longTokens.length > 0) return longTokens;
  return tokens.length === 1 && tokens[0].length === 2 ? tokens : [];
}

/**
 * Strip parentheticals like "(From Main Vaapas Aaunga)" or "[Remix]" for cleaner search queries.
 */
export function stripTitleDecorations(title) {
  return (title || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strict confidence check for direct Listen-on deep links.
 * Requires non-empty expected artist & title, exact normalized (or decoration-stripped)
 * title match, and direct artist token match (never album-only or title-only).
 */
export function isHighConfidenceTrackMatch({
  expectedArtist = '',
  expectedTitle = '',
  matchedArtist = '',
  matchedTitle = '',
} = {}) {
  const expArtistNorm = normalizeForCompare(expectedArtist);
  const expTitleNorm = normalizeForCompare(expectedTitle);
  const candArtistNorm = normalizeForCompare(matchedArtist);
  const candTitleNorm = normalizeForCompare(matchedTitle);
  if (!expArtistNorm || !expTitleNorm || !candArtistNorm || !candTitleNorm) return false;

  const expTitleStripped = normalizeForCompare(stripTitleDecorations(expectedTitle));
  const candTitleStripped = normalizeForCompare(stripTitleDecorations(matchedTitle));
  const titleExact =
    candTitleNorm === expTitleNorm ||
    (expTitleStripped.length >= 2 && candTitleStripped === expTitleStripped);
  if (!titleExact) return false;

  if (candArtistNorm === expArtistNorm) return true;

  const expArtists = splitArtists(expectedArtist);
  const candArtists = splitArtists(matchedArtist);
  if (!expArtists.length || !candArtists.length) return false;

  return expArtists.some((ea) =>
    candArtists.some((ca) => {
      if (ea === ca) return true;
      const shorter = ea.length <= ca.length ? ea : ca;
      const longer = ea.length <= ca.length ? ca : ea;
      if (shorter.length < 4) return false;
      const shortWords = shorter.split(/\s+/).filter(Boolean);
      const longWordSet = new Set(longer.split(/\s+/).filter(Boolean));
      return shortWords.length > 0 && shortWords.every((w) => longWordSet.has(w));
    }),
  );
}

/**
 * Validate and normalize a direct platform track URL.
 * Returns '' if invalid, non-HTTPS, or not a direct track/release URL.
 */
export function sanitizeDeepLinkUrl(rawUrl, platform) {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.length > 512) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const host = parsed.hostname.toLowerCase();

    if (platform === 'appleMusic') {
      if (host !== 'music.apple.com' && host !== 'itunes.apple.com') return '';
      const hasTrackPath =
        /\/song\/[^/]+\/\d+/i.test(parsed.pathname) ||
        /\/song\/\d+/i.test(parsed.pathname) ||
        (/\/album\//i.test(parsed.pathname) && /^\d+$/.test(parsed.searchParams.get('i') || ''));
      if (!hasTrackPath) return '';
      const out = new URL(parsed.href);
      out.protocol = 'https:';
      out.hostname = 'music.apple.com';
      return out.href;
    }

    if (platform === 'spotify') {
      if (host !== 'open.spotify.com') return '';
      const m = parsed.pathname.match(/^\/track\/([A-Za-z0-9]{10,40})(?:\/|$)/);
      return m ? `https://open.spotify.com/track/${m[1]}` : '';
    }

    if (platform === 'youtubeMusic') {
      if (host !== 'music.youtube.com' && host !== 'www.youtube.com' && host !== 'youtube.com') {
        return '';
      }
      const vid = parsed.searchParams.get('v') || '';
      return /^[A-Za-z0-9_-]{11}$/.test(vid) ? `https://music.youtube.com/watch?v=${vid}` : '';
    }

    if (platform === 'deezer') {
      if (host !== 'www.deezer.com' && host !== 'deezer.com') return '';
      const m = parsed.pathname.match(/^\/(?:[a-z]{2}\/)?track\/(\d+)(?:\/|$)/i);
      return m ? `https://www.deezer.com/track/${m[1]}` : '';
    }

    return '';
  } catch {
    return '';
  }
}

async function queryItunesOnce(term, expectedArtist, expectedTitle, artistList, { exactTitleOnly = false } = {}) {
  const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=6`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(itunesUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { error: true, match: null };
    const data = await res.json();

    const normTitle = normalizeForCompare(expectedTitle);
    const strippedNormTitle = normalizeForCompare(stripTitleDecorations(expectedTitle));

    const match = (data.results || []).find((item) => {
      if (!item.artworkUrl100) return false;
      const itemTitle = normalizeForCompare(item.trackName);
      const itemArtist = normalizeForCompare(item.artistName);
      const itemAlbum = normalizeForCompare(item.collectionName);

      const titleOk = exactTitleOnly
        ? Boolean(
            (normTitle && itemTitle === normTitle) ||
              (strippedNormTitle.length >= 4 && itemTitle === strippedNormTitle),
          )
        : Boolean(
            (normTitle &&
              (normTitle.length >= 4 && itemTitle.length >= 4
                ? itemTitle.includes(normTitle) || normTitle.includes(itemTitle)
                : itemTitle === normTitle)) ||
              (strippedNormTitle.length >= 4 &&
                itemTitle.length >= 4 &&
                (itemTitle.includes(strippedNormTitle) || strippedNormTitle.includes(itemTitle))),
          );

      if (!titleOk) return false;
      if (artistList.length === 0) return true;

      // Accept if ANY individual artist matches itemArtist OR itemAlbum (handles Bollywood "Film - Song" format!)
      return artistList.some((a) => {
        if (a.length < 3) {
          return itemArtist === a || (itemAlbum && itemAlbum === a);
        }
        return (
          itemArtist.includes(a) ||
          (itemArtist.length >= 3 && a.includes(itemArtist)) ||
          (itemAlbum && (itemAlbum.includes(a) || (itemAlbum.length >= 3 && a.includes(itemAlbum))))
        );
      });
    });

    if (!match) return { error: false, match: null };
    const highConfidence = isHighConfidenceTrackMatch({
      expectedArtist,
      expectedTitle,
      matchedArtist: match.artistName,
      matchedTitle: match.trackName,
    });
    const appleMusicUrl = highConfidence
      ? sanitizeDeepLinkUrl(match.trackViewUrl, 'appleMusic')
      : '';
    return {
      error: false,
      match: {
        artworkUrl: match.artworkUrl100.replace(/100x100(bb)?/i, '600x600$1'),
        source: 'itunes',
        matchedArtist: match.artistName,
        matchedTitle: match.trackName,
        album: match.collectionName || '',
        durationMs: Number(match.trackTimeMillis) || 0,
        trackId: match.trackId ? String(match.trackId) : '',
        ...(appleMusicUrl
          ? { trackViewUrl: appleMusicUrl, deepLinks: { appleMusic: appleMusicUrl } }
          : {}),
      },
    };
  } catch {
    clearTimeout(timer);
    return { error: true, match: null };
  }
}

/**
 * Multi-pass artwork lookup:
 *   Pass 1: full artist + title (iTunes 600x600 verified)
 *   Pass 2: primary artist + stripped title (fixes multi-artist & "(From Movie)" tracks)
 *   Pass 3: title-only (exact match when artist is empty; fixes Bollywood "Film - Song")
 *   Pass 4: Worker fallback (Deezer -> MusicBrainz + CAA, verified)
 *   Pass 5: Direct stream amgArtworkURL (last resort — iHeart sometimes sends generic heart placeholder)
 */
export async function lookupSongArtwork(artist, title, { workerBaseUrl, dataSaver = false, directArtUrl = '' } = {}) {
  if (dataSaver) return { status: 'skipped', artworkUrl: null, source: null };
  if (!title) return { status: 'not-found', artworkUrl: null, source: null };

  const cacheKey = `${normalizeForCompare(artist)}::${normalizeForCompare(title)}`;
  const cached = artworkCache.get(cacheKey);
  if (cached !== undefined) {
    return cached
      ? { status: 'found', ...cached }
      : { status: 'not-found', artworkUrl: null, source: null };
  }

  let networkError = false;
  const artists = splitArtists(artist);
  const cleanTitle = stripTitleDecorations(title);
  const primaryArtist = artists[0] || '';

  // Build deduplicated query passes
  const queries = [];
  if (artist) queries.push({ term: `${artist} ${title}`, verifyArtists: artists });
  if (primaryArtist && (artists.length > 1 || cleanTitle !== title)) {
    queries.push({ term: `${primaryArtist} ${cleanTitle}`, verifyArtists: artists });
  }
  if (cleanTitle.length >= 4) {
    queries.push({
      term: cleanTitle,
      verifyArtists: artists.length > 0 ? artists : [],
      exactTitleOnly: artists.length === 0,
    });
  }

  const seenTerms = new Set();
  for (const q of queries) {
    const key = q.term.toLowerCase().trim();
    if (!key || seenTerms.has(key)) continue;
    seenTerms.add(key);

    const { error, match } = await queryItunesOnce(q.term, artist, title, q.verifyArtists, {
      exactTitleOnly: Boolean(q.exactTitleOnly),
    });
    if (error) networkError = true;
    if (match) {
      artworkCache.set(cacheKey, match);
      return { status: 'found', ...match };
    }
  }

  // Worker fallback (Deezer -> MusicBrainz + CAA) using primary artist + stripped title
  const base = (workerBaseUrl || CONFIG.workerBaseUrl || '').replace(/\/+$/, '');
  if (base) {
    try {
      const qs = new URLSearchParams({ artist: primaryArtist || artist || '', title: cleanTitle || title });
      const res = await fetch(`${base}/api/artwork?${qs.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.artworkUrl) {
          artworkCache.set(cacheKey, data);
          return { status: 'found', ...data };
        }
      } else {
        networkError = true;
      }
    } catch {
      networkError = true;
    }
  }

  // Pass 5: Last-resort stream amgArtworkURL (iHeart can send a generic heart placeholder)
  if (directArtUrl && /^https:\/\//i.test(directArtUrl)) {
    const upgradedDirect = directArtUrl
      .replace(/fit\(\d+,\d+\)/gi, 'fit(600,600)')
      .replace(/contain\(\d+,\d+\)/gi, 'contain(600,600)');
    const result = { artworkUrl: upgradedDirect, source: 'stream-icy', matchedArtist: artist, matchedTitle: title };
    artworkCache.set(cacheKey, result);
    return { status: 'found', ...result };
  }

  if (!networkError) {
    artworkCache.set(cacheKey, null);
    return { status: 'not-found', artworkUrl: null, source: null };
  }
  return { status: 'error', artworkUrl: null, source: null };
}

/**
 * Resolve station thumbnail URL (returns '' when none exists so the UI renders
 * the native Anton-font Swiss monogram tile instead of an isolated SVG data URL).
 */
export async function resolveStationThumbnail(station, { workerBaseUrl, dataSaver = false } = {}) {
  if (!station || dataSaver) return '';

  const cached = faviconCache.get(station.stationuuid);
  if (cached !== undefined) return cached;

  const upgraded = upgradeThumbnailUrl(station.favicon);
  if (upgraded && upgraded.startsWith('https://')) {
    faviconCache.set(station.stationuuid, upgraded);
    return upgraded;
  }

  const base = (workerBaseUrl || CONFIG.workerBaseUrl || '').replace(/\/+$/, '');
  if (base && station.homepage && /^https?:\/\//i.test(station.homepage)) {
    try {
      const res = await fetch(`${base}/api/favicon?homepage=${encodeURIComponent(station.homepage)}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.iconUrl && data.iconUrl.startsWith('https://')) {
          faviconCache.set(station.stationuuid, data.iconUrl);
          return data.iconUrl;
        }
      }
    } catch {
      // Fall through to native monogram
    }
  }

  faviconCache.set(station.stationuuid, '');
  return '';
}
