/**
 * Plain-text lyrics waterfall (zero API keys, Cloudflare Workers compatible):
 *   1. LRCLIB exact (/api/get)
 *   2. LRCLIB search (/api/search, verified artist + title match)
 *   3. Apple Music via Paxsenix (/apple-music/lyrics?id=<trackId>, with iTunes trackId fallback)
 *   4. YouTube Music InnerTube (search -> next -> browse MPLYt_)
 *   5. NetEase Cloud Music (search -> /api/song/lyric)
 *   6. KuGou (krcs search -> krcs download fmt=lrc)
 *   7. Lyrics.ovh (/v1/<artist>/<title>)
 *
 * Always strips timestamps/sync tags and returns clean plain text (no sync).
 */

const USER_AGENT = 'SQUELCH-Radio/1.0 (https://squelch.prakhartri.me)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function normalizeText(str) {
  return String(str || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function stripTitleDecorations(title) {
  return String(title || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s*-\s*(?:remaster(?:ed)?|radio edit|single version|album version|explicit|clean|live|acoustic|mono|stereo)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getPrimaryArtist(artist) {
  const parts = String(artist || '')
    .split(/\s*(?:,|&|\/|;|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b|\band\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts[0] || String(artist || '').trim();
}

export function splitArtistTokens(artist) {
  return String(artist || '')
    .split(/\s*(?:,|&|\/|;|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b|\band\b)\s*/i)
    .map((s) => normalizeText(s))
    .filter((s) => s.length >= 2);
}

/**
 * Verify that a candidate track matches the requested artist & title.
 */
export function isLyricsMatch({ expectedArtist, expectedTitle, matchedArtist, matchedTitle }) {
  const expTitle = normalizeText(expectedTitle);
  const expTitleStripped = normalizeText(stripTitleDecorations(expectedTitle));
  const candTitle = normalizeText(matchedTitle);
  const candTitleStripped = normalizeText(stripTitleDecorations(matchedTitle));
  if (!expTitle || !candTitle) return false;

  const titleOk =
    candTitle === expTitle ||
    candTitleStripped === expTitleStripped ||
    (expTitleStripped.length >= 4 &&
      (candTitleStripped.includes(expTitleStripped) || expTitleStripped.includes(candTitleStripped)));
  if (!titleOk) return false;

  const expArtistTokens = splitArtistTokens(expectedArtist);
  const candArtistNorm = normalizeText(matchedArtist);
  if (expArtistTokens.length === 0) return true;
  if (!candArtistNorm) return false;

  const candCompact = candArtistNorm.replace(/\s+/g, '');
  return expArtistTokens.some((tok) => {
    const tokCompact = tok.replace(/\s+/g, '');
    return (
      candArtistNorm.includes(tok) ||
      (tok.length >= 4 && tok.includes(candArtistNorm)) ||
      (tokCompact.length >= 4 && (candCompact.includes(tokCompact) || tokCompact.includes(candCompact)))
    );
  });
}

/**
 * Strip LRC/ELRC timestamps, metadata headers, and noisy boilerplate to produce clean plain text.
 */
export function cleanPlainLyrics(raw) {
  if (!raw || typeof raw !== 'string') return '';

  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    // Lyrics.ovh sometimes prepends a French header line
    .replace(/^Paroles de la chanson\s+.*?\s+par\s+.*?\n+/i, '')
    // Strip enhanced LRC inline word timestamps <00:12.34>
    .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '')
    // Strip standard LRC line timestamps [00:12.34] or [00:12:34]
    .replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '');

  const lines = text.split('\n');
  const cleaned = [];
  let skippingCreditHeader = true;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // Drop LRC metadata tags like [ar:Sade], [ti:Pearls], [by:...], [id:$00000000]
    if (/^\[(?:ar|ti|al|by|offset|id|hash|sign|qq|total|re|ve|length|au|lr):[^\]]*\]$/i.test(line)) {
      continue;
    }

    // Drop leading NetEase/KuGou metadata lines (e.g., "作词 : ...", "作曲 : ...", "Title - Artist")
    if (skippingCreditHeader) {
      if (!line) continue;
      if (
        /^(?:作词|作曲|编曲|制作人|混音|母带|录音|词|曲|演唱|歌手|lyricist|composer|arranger|producer|written by)\s*[:：]/i.test(
          line,
        ) ||
        /^纯音乐，请欣赏/.test(line)
      ) {
        continue;
      }
      skippingCreditHeader = false;
    }

    cleaned.push(line);
  }

  const joined = cleaned
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Reject junk/placeholder responses
  if (joined.length < 20) return '';
  if (/^(?:instrumental|纯音乐|no lyrics)/i.test(joined) && joined.length < 60) return '';

  return joined;
}

/**
 * Extract plain-text lyrics from Paxsenix / Apple Music structured JSON.
 */
export function extractAppleMusicLyrics(data) {
  const items = Array.isArray(data?.content) ? data.content : [];
  if (items.length === 0) return '';

  const out = [];
  let prevSection = null;

  for (const item of items) {
    if (item?.background) continue;
    let lineText = '';
    if (typeof item?.text === 'string') {
      lineText = item.text.trim();
    } else if (Array.isArray(item?.text)) {
      let acc = '';
      for (const seg of item.text) {
        const piece = typeof seg?.text === 'string' ? seg.text : '';
        if (!piece) continue;
        acc += piece;
        if (!seg?.part) acc += ' ';
      }
      lineText = acc.replace(/\s+([,.;!?])/g, '$1').trim();
    }

    if (!lineText) continue;

    const sectionKey = item?.sectionBegin ?? null;
    if (prevSection !== null && sectionKey !== null && sectionKey !== prevSection && out.length > 0) {
      out.push('');
    }
    prevSection = sectionKey;
    out.push(lineText);
  }

  return cleanPlainLyrics(out.join('\n'));
}

function decodeBase64Utf8(b64) {
  const binary = atob(String(b64 || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------------------------------------------------------
 * Provider 1 & 2: LRCLIB (/api/get exact -> /api/search fuzzy)
 * -------------------------------------------------------------------------- */
async function tryLrclibExact({ artist, title, album, durationSec }, timeoutMs) {
  const params = new URLSearchParams({
    artist_name: artist,
    track_name: title,
  });
  if (album) params.set('album_name', album);
  if (durationSec > 0) params.set('duration', String(Math.round(durationSec)));

  const data = await fetchJsonWithTimeout(
    `https://lrclib.net/api/get?${params.toString()}`,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } },
    timeoutMs,
  );
  if (!data || data.statusCode === 404) return null;

  if (data.instrumental && !data.plainLyrics && !data.syncedLyrics) {
    return { found: true, instrumental: true, lyrics: '', source: 'LRCLIB' };
  }

  const text = cleanPlainLyrics(data.plainLyrics || data.syncedLyrics || '');
  if (!text) return null;
  return { found: true, instrumental: false, lyrics: text, source: 'LRCLIB' };
}

async function tryLrclibSearch({ artist, title, durationSec }, timeoutMs) {
  const primaryArtist = getPrimaryArtist(artist);
  const cleanTitle = stripTitleDecorations(title);
  const queries = [
    `https://lrclib.net/api/search?track_name=${encodeURIComponent(cleanTitle)}&artist_name=${encodeURIComponent(primaryArtist)}`,
    `https://lrclib.net/api/search?q=${encodeURIComponent(`${primaryArtist} ${cleanTitle}`)}`,
  ];

  for (const url of queries) {
    const list = await fetchJsonWithTimeout(
      url,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } },
      timeoutMs,
    );
    if (!Array.isArray(list) || list.length === 0) continue;

    // Prefer matching candidate with plainLyrics/syncedLyrics and closest duration
    const matching = list.filter((item) =>
      isLyricsMatch({
        expectedArtist: artist,
        expectedTitle: title,
        matchedArtist: item?.artistName,
        matchedTitle: item?.trackName || item?.name,
      }),
    );

    if (matching.length === 0) continue;

    matching.sort((a, b) => {
      const aHas = a.plainLyrics || a.syncedLyrics ? 1 : 0;
      const bHas = b.plainLyrics || b.syncedLyrics ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (durationSec > 0) {
        const aDiff = Math.abs((Number(a.duration) || 0) - durationSec);
        const bDiff = Math.abs((Number(b.duration) || 0) - durationSec);
        return aDiff - bDiff;
      }
      return 0;
    });

    const best = matching[0];
    if (best.instrumental && !best.plainLyrics && !best.syncedLyrics) {
      return { found: true, instrumental: true, lyrics: '', source: 'LRCLIB' };
    }
    const text = cleanPlainLyrics(best.plainLyrics || best.syncedLyrics || '');
    if (text) {
      return { found: true, instrumental: false, lyrics: text, source: 'LRCLIB' };
    }
  }

  return null;
}

/* --------------------------------------------------------------------------
 * Provider 3: Apple Music (via Paxsenix public lyrics endpoint + iTunes trackId)
 * -------------------------------------------------------------------------- */
async function resolveItunesTrackId({ artist, title }, timeoutMs) {
  const term = `${getPrimaryArtist(artist)} ${stripTitleDecorations(title)}`.trim();
  const data = await fetchJsonWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=5`,
    { headers: { 'User-Agent': USER_AGENT } },
    timeoutMs,
  );
  const results = Array.isArray(data?.results) ? data.results : [];
  for (const item of results) {
    if (
      item?.trackId &&
      isLyricsMatch({
        expectedArtist: artist,
        expectedTitle: title,
        matchedArtist: item.artistName,
        matchedTitle: item.trackName,
      })
    ) {
      return String(item.trackId);
    }
  }
  return '';
}

async function tryAppleMusicPaxsenix({ artist, title, appleTrackId }, timeoutMs) {
  let trackId = /^\d+$/.test(String(appleTrackId || '')) ? String(appleTrackId) : '';
  if (!trackId) {
    trackId = await resolveItunesTrackId({ artist, title }, Math.min(timeoutMs, 3000));
  }
  if (!trackId) return null;

  const data = await fetchJsonWithTimeout(
    `https://lyrics.paxsenix.org/apple-music/lyrics?id=${encodeURIComponent(trackId)}`,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } },
    timeoutMs,
  );
  if (!data) return null;

  const text = extractAppleMusicLyrics(data);
  if (!text) return null;
  return { found: true, instrumental: false, lyrics: text, source: 'Apple Music' };
}

/* --------------------------------------------------------------------------
 * Provider 4: YouTube Music (Public InnerTube search -> next -> browse MPLYt_)
 * -------------------------------------------------------------------------- */
function collectYtMusicCandidates(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectYtMusicCandidates(item, out);
    return out;
  }
  if (node.musicResponsiveListItemRenderer) {
    const r = node.musicResponsiveListItemRenderer;
    const cols = Array.isArray(r.flexColumns) ? r.flexColumns : [];
    const colTexts = cols.map((c) => {
      const runs = c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
      return Array.isArray(runs) ? runs.map((x) => x.text || '').join('') : '';
    });
    const vid =
      r?.playlistItemData?.videoId ||
      r?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
        ?.watchEndpoint?.videoId ||
      '';
    if (vid && colTexts[0]) {
      out.push({ videoId: vid, title: colTexts[0], meta: colTexts.slice(1).join(' ') });
    }
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectYtMusicCandidates(val, out);
  }
  return out;
}

async function tryYoutubeMusic({ artist, title }, timeoutMs) {
  const ctx = {
    client: { clientName: 'WEB_REMIX', clientVersion: '1.20260101.01.00', hl: 'en', gl: 'US' },
  };
  const headers = {
    'Content-Type': 'application/json',
    Origin: 'https://music.youtube.com',
    'User-Agent': BROWSER_UA,
  };

  const query = `${getPrimaryArtist(artist)} ${stripTitleDecorations(title)}`.trim();
  const searchData = await fetchJsonWithTimeout(
    'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ context: ctx, query, params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV' }),
    },
    timeoutMs,
  );
  if (!searchData) return null;

  const candidates = collectYtMusicCandidates(searchData);
  const match = candidates.find((c) =>
    isLyricsMatch({
      expectedArtist: artist,
      expectedTitle: title,
      matchedArtist: c.meta,
      matchedTitle: c.title,
    }),
  );
  if (!match?.videoId) return null;

  const nextData = await fetchJsonWithTimeout(
    'https://music.youtube.com/youtubei/v1/next?prettyPrint=false',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ context: ctx, videoId: match.videoId }),
    },
    timeoutMs,
  );
  if (!nextData) return null;

  const browseMatch = JSON.stringify(nextData).match(/"browseId":"(MPLYt_[^"]+)"/);
  if (!browseMatch?.[1]) return null;

  const browseData = await fetchJsonWithTimeout(
    'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ context: ctx, browseId: browseMatch[1] }),
    },
    timeoutMs,
  );
  const runs =
    browseData?.contents?.sectionListRenderer?.contents?.[0]?.musicDescriptionShelfRenderer?.description?.runs;
  if (!Array.isArray(runs)) return null;

  const text = cleanPlainLyrics(runs.map((r) => r.text || '').join(''));
  if (!text) return null;
  return { found: true, instrumental: false, lyrics: text, source: 'YouTube Music' };
}

/* --------------------------------------------------------------------------
 * Provider 5: NetEase Cloud Music
 * -------------------------------------------------------------------------- */
async function tryNetease({ artist, title }, timeoutMs) {
  const headers = { 'User-Agent': BROWSER_UA, Referer: 'https://music.163.com/' };
  const query = `${getPrimaryArtist(artist)} ${stripTitleDecorations(title)}`.trim();

  const search = await fetchJsonWithTimeout(
    `https://music.163.com/api/search/get?s=${encodeURIComponent(query)}&type=1&limit=5`,
    { headers },
    timeoutMs,
  );
  const songs = Array.isArray(search?.result?.songs) ? search.result.songs : [];
  const song = songs.find((s) =>
    isLyricsMatch({
      expectedArtist: artist,
      expectedTitle: title,
      matchedArtist: Array.isArray(s?.artists) ? s.artists.map((a) => a.name).join(' ') : '',
      matchedTitle: s?.name,
    }),
  );
  if (!song?.id) return null;

  const lyr = await fetchJsonWithTimeout(
    `https://music.163.com/api/song/lyric?id=${encodeURIComponent(String(song.id))}&lv=1`,
    { headers },
    timeoutMs,
  );
  const raw = lyr?.lrc?.lyric || '';
  const text = cleanPlainLyrics(raw);
  if (!text) return null;
  return { found: true, instrumental: false, lyrics: text, source: 'NetEase' };
}

/* --------------------------------------------------------------------------
 * Provider 6: KuGou
 * -------------------------------------------------------------------------- */
async function tryKugou({ artist, title }, timeoutMs) {
  const keyword = `${getPrimaryArtist(artist)}-${stripTitleDecorations(title)}`;
  const search = await fetchJsonWithTimeout(
    `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=${encodeURIComponent(keyword)}`,
    { headers: { 'User-Agent': BROWSER_UA } },
    timeoutMs,
  );
  const candidates = Array.isArray(search?.candidates) ? search.candidates : [];
  const cand = candidates.find((c) =>
    isLyricsMatch({
      expectedArtist: artist,
      expectedTitle: title,
      matchedArtist: c?.singer,
      matchedTitle: c?.song,
    }),
  );
  if (!cand?.id || !cand?.accesskey) return null;

  const dl = await fetchJsonWithTimeout(
    `https://krcs.kugou.com/download?ver=1&man=yes&client=pc&fmt=lrc&id=${encodeURIComponent(String(cand.id))}&accesskey=${encodeURIComponent(String(cand.accesskey))}`,
    { headers: { 'User-Agent': BROWSER_UA } },
    timeoutMs,
  );
  if (!dl?.content) return null;

  const decoded = decodeBase64Utf8(dl.content);
  const text = cleanPlainLyrics(decoded);
  if (!text) return null;
  return { found: true, instrumental: false, lyrics: text, source: 'KuGou' };
}

/* --------------------------------------------------------------------------
 * Provider 7: Lyrics.ovh
 * -------------------------------------------------------------------------- */
async function tryLyricsOvh({ artist, title }, timeoutMs) {
  const attempts = [[artist, title]];
  const primary = getPrimaryArtist(artist);
  const stripped = stripTitleDecorations(title);
  if (primary !== artist || stripped !== title) {
    attempts.push([primary, stripped]);
  }

  for (const [a, t] of attempts) {
    if (!a || !t) continue;
    const data = await fetchJsonWithTimeout(
      `https://api.lyrics.ovh/v1/${encodeURIComponent(a)}/${encodeURIComponent(t)}`,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } },
      timeoutMs,
    );
    const text = cleanPlainLyrics(data?.lyrics || '');
    if (text) {
      return { found: true, instrumental: false, lyrics: text, source: 'Lyrics.ovh' };
    }
  }
  return null;
}

/* --------------------------------------------------------------------------
 * Main Waterfall Entry Point
 * -------------------------------------------------------------------------- */
export async function lookupTrackLyrics(
  { artist = '', title = '', album = '', durationSec = 0, appleTrackId = '' } = {},
  timeoutMs = 4500,
) {
  const cleanArtist = String(artist || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return { ok: false, found: false, instrumental: false, lyrics: '', source: null, tried: [] };
  }

  const perProviderTimeout = Math.max(2500, Math.min(timeoutMs, 5500));
  const tried = [];

  const providers = [
    { name: 'LRCLIB', fn: () => tryLrclibExact({ artist: cleanArtist, title: cleanTitle, album, durationSec }, perProviderTimeout) },
    { name: 'LRCLIB Search', fn: () => tryLrclibSearch({ artist: cleanArtist, title: cleanTitle, durationSec }, perProviderTimeout) },
    { name: 'Apple Music', fn: () => tryAppleMusicPaxsenix({ artist: cleanArtist, title: cleanTitle, appleTrackId }, perProviderTimeout) },
    { name: 'YouTube Music', fn: () => tryYoutubeMusic({ artist: cleanArtist, title: cleanTitle }, perProviderTimeout) },
    { name: 'NetEase', fn: () => tryNetease({ artist: cleanArtist, title: cleanTitle }, perProviderTimeout) },
    { name: 'KuGou', fn: () => tryKugou({ artist: cleanArtist, title: cleanTitle }, perProviderTimeout) },
    { name: 'Lyrics.ovh', fn: () => tryLyricsOvh({ artist: cleanArtist, title: cleanTitle }, perProviderTimeout) },
  ];

  for (const p of providers) {
    tried.push(p.name);
    try {
      const hit = await p.fn();
      if (hit?.found) {
        return {
          ok: true,
          found: true,
          instrumental: Boolean(hit.instrumental),
          lyrics: hit.lyrics || '',
          source: hit.source,
          tried,
        };
      }
    } catch {
      // Continue to next fallback provider
    }
  }

  return {
    ok: true,
    found: false,
    instrumental: false,
    lyrics: '',
    source: null,
    tried,
  };
}
