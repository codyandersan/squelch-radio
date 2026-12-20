/**
 * Artwork fallback proxy: Deezer Search API -> MusicBrainz + Cover Art Archive.
 * Used only when client-side iTunes Search API returns no match.
 */

const UA = 'SignalRadio/1.0 (https://github.com/signal-radio)';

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
  const track = data?.data?.[0];
  if (!track) return null;

  const cover =
    track.album?.cover_xl ||
    track.album?.cover_big ||
    track.album?.cover_medium ||
    track.artist?.picture_xl ||
    null;

  if (!cover) return null;
  return {
    source: 'deezer',
    artworkUrl: cover,
    matchedArtist: track.artist?.name || artist,
    matchedTitle: track.title || title,
    album: track.album?.title || '',
  };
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
