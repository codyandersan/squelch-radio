/**
 * Artwork fallback proxy: Deezer Search API -> MusicBrainz + Cover Art Archive.
 * Used only when client-side iTunes Search API returns no match.
 */

const UA = 'SquelchRadio/1.0 (https://github.com/codyandersan)';

function normalizeForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDecorations(str) {
  return String(str || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeLuceneTerm(str) {
  return String(str || '').replace(/[\\"]/g, '\\$&').trim();
}

function isStrictTrackMatch(expectedArtist, expectedTitle, matchedArtist, matchedTitle) {
  const expArtist = normalizeForMatch(expectedArtist);
  const expTitle = normalizeForMatch(expectedTitle);
  const candArtist = normalizeForMatch(matchedArtist);
  const candTitle = normalizeForMatch(matchedTitle);
  if (!expArtist || !expTitle || !candArtist || !candTitle) return false;

  const expTitleStripped = normalizeForMatch(stripDecorations(expectedTitle));
  const candTitleStripped = normalizeForMatch(stripDecorations(matchedTitle));
  const titleExact =
    candTitle === expTitle ||
    (expTitleStripped.length >= 2 && candTitleStripped === expTitleStripped);
  if (!titleExact) return false;

  if (candArtist === expArtist) return true;
  const splitTokens = (s) =>
    String(s || '')
      .split(/\s*(?:,|&|\/|\band\b|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)
      .map(normalizeForMatch)
      .filter((t) => t.length >= 2);
  const expArtists = splitTokens(expectedArtist);
  const candArtists = splitTokens(matchedArtist);
  if (!expArtists.length || !candArtists.length) return false;

  return expArtists.some((ea) =>
    candArtists.some((ca) => {
      if (ea === ca) return true;
      const shorter = ea.length <= ca.length ? ea : ca;
      const longer = ea.length <= ca.length ? ca : ea;
      if (shorter.length < 4) return false;
      const shortWords = shorter.split(' ').filter(Boolean);
      const longWordSet = new Set(longer.split(' ').filter(Boolean));
      return shortWords.length > 0 && shortWords.every((w) => longWordSet.has(w));
    }),
  );
}

function sanitizeDeezerTrackUrl(rawUrl, trackId) {
  const fallback = trackId && /^\d+$/.test(String(trackId)) ? `https://www.deezer.com/track/${trackId}` : '';
  const raw = String(rawUrl || '').trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'www.deezer.com' && host !== 'deezer.com') return fallback;
    if (!/^\/(?:[a-z]{2}\/)?track\/\d+(?:\/|$)/i.test(parsed.pathname)) return fallback;
    return `https://www.deezer.com${parsed.pathname}`;
  } catch {
    return fallback;
  }
}

function isPlausibleMatch(expected, candidate) {
  const exp = normalizeForMatch(expected);
  const cand = normalizeForMatch(candidate);
  if (!exp) return true;
  if (!cand) return false;
  if (exp === cand || cand.includes(exp) || exp.includes(cand)) return true;

  const expTokens = exp.split(' ').filter((t) => t.length > 1);
  if (!expTokens.length) return false;
  const candSet = new Set(cand.split(' '));
  const hits = expTokens.filter((t) => candSet.has(t)).length;
  return hits / expTokens.length >= 0.6;
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupDeezer(artist, title, timeoutMs) {
  const q = artist ? `artist:"${artist}" track:"${title}"` : title;
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=3`;
  const data = await fetchJsonWithTimeout(url, timeoutMs);
  const tracks = data?.data || [];

  for (const track of tracks) {
    const matchedArtist = track.artist?.name || '';
    const matchedTitle = track.title || '';
    if (!isPlausibleMatch(title, matchedTitle)) continue;
    if (artist && !isPlausibleMatch(artist, matchedArtist)) continue;

    const cover =
      track.album?.cover_xl ||
      track.album?.cover_big ||
      track.album?.cover_medium ||
      track.artist?.picture_xl ||
      null;

    if (!cover) continue;
    const highConfidence = isStrictTrackMatch(artist, title, matchedArtist, matchedTitle);
    const trackViewUrl = highConfidence ? sanitizeDeezerTrackUrl(track.link, track.id) : '';
    return {
      source: 'deezer',
      artworkUrl: cover,
      matchedArtist: matchedArtist || artist,
      matchedTitle: matchedTitle || title,
      album: track.album?.title || '',
      durationMs: Number(track.duration) > 0 ? Number(track.duration) * 1000 : 0,
      trackId: track.id ? String(track.id) : '',
      ...(trackViewUrl ? { trackViewUrl, deepLinks: { deezer: trackViewUrl } } : {}),
    };
  }
  return null;
}

async function lookupMusicBrainz(artist, title, timeoutMs) {
  const parts = [];
  if (title) parts.push(`recording:"${escapeLuceneTerm(title)}"`);
  if (artist) parts.push(`artist:"${escapeLuceneTerm(artist)}"`);
  if (!parts.length) return null;

  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(parts.join(' AND '))}&fmt=json&limit=3`;
  const data = await fetchJsonWithTimeout(url, timeoutMs);
  const recordings = data?.recordings || [];

  for (const rec of recordings) {
    const matchedArtist = (rec['artist-credit'] || [])
      .map((c) => c?.name || c?.artist?.name || '')
      .filter(Boolean)
      .join(' ');
    const matchedTitle = rec.title || '';
    if (!isPlausibleMatch(title, matchedTitle)) continue;
    if (artist && !isPlausibleMatch(artist, matchedArtist)) continue;

    const releaseId = rec.releases?.[0]?.id;
    if (!releaseId) continue;
    const caaUrl = `https://coverartarchive.org/release/${releaseId}/front-500`;
    // Verify image exists via HEAD with short timeout
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 3500));
    try {
      const head = await fetch(caaUrl, {
        method: 'HEAD',
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': UA },
      });
      if (head.ok) {
        return {
          source: 'musicbrainz',
          artworkUrl: head.url || caaUrl,
          matchedArtist: rec['artist-credit']?.[0]?.name || artist,
          matchedTitle: rec.title || title,
          album: rec.releases?.[0]?.title || '',
          durationMs: Number(rec.length) > 0 ? Number(rec.length) : 0,
          recordingId: rec.id || '',
          releaseId,
        };
      }
    } catch {
      // Try next candidate
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function lookupFallbackArtwork(artist, title, timeoutMs = 5000) {
  const deezer = await lookupDeezer(artist, title, timeoutMs);
  if (deezer) return deezer;

  const mb = await lookupMusicBrainz(artist, title, timeoutMs);
  if (mb) return mb;

  return { source: 'none', artworkUrl: null };
}
