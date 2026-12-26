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
    return {
      source: 'deezer',
      artworkUrl: cover,
      matchedArtist: matchedArtist || artist,
      matchedTitle: matchedTitle || title,
      album: track.album?.title || '',
    };
  }
  return null;
}

async function lookupMusicBrainz(artist, title, timeoutMs) {
  const parts = [];
  if (title) parts.push(`recording:"${title}"`);
  if (artist) parts.push(`artist:"${artist}"`);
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
