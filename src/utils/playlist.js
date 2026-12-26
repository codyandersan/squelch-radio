/**
 * Custom stream URL validation and M3U / M3U8 / PLS playlist import & export.
 */

function simpleHash(str) {
  let hash = 5381;
  const input = String(str || '');
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function deriveNameFromUrl(parsedUrl) {
  const host = parsedUrl.hostname.replace(/^www\./i, '');
  const seg = parsedUrl.pathname
    .split('/')
    .filter(Boolean)
    .pop();
  if (seg && seg.length <= 40 && !/^stream$/i.test(seg)) {
    let decodedSeg = seg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      decodedSeg = seg;
    }
    const cleanSeg = decodedSeg.replace(/\.(m3u8?|pls|mp3|aac|ogg)$/i, '');
    if (cleanSeg) return `${host} — ${cleanSeg}`;
  }
  return host || 'Custom Stream';
}

/**
 * Validate a custom http:/https: stream URL and return a normalized station object,
 * or null if invalid.
 */
export function parseCustomStreamUrl(rawUrl, customName = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const url = parsed.href;
  const isHls = /\.m3u8(\?|$)/i.test(url);
  const name = String(customName || '').trim() || deriveNameFromUrl(parsed);

  return {
    stationuuid: `custom-${simpleHash(url)}`,
    name,
    url,
    url_resolved: url,
    homepage: '',
    favicon: '',
    countrycode: 'USR',
    codec: isHls ? 'HLS' : 'Stream',
    bitrate: 0,
    hls: isHls,
    tags: ['custom'],
    isCustom: true,
  };
}

function parsePlsText(lines) {
  const files = new Map();
  const titles = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const fileMatch = line.match(/^File(\d+)\s*=\s*(.+)$/i);
    if (fileMatch) {
      files.set(fileMatch[1], fileMatch[2].trim());
      continue;
    }
    const titleMatch = line.match(/^Title(\d+)\s*=\s*(.+)$/i);
    if (titleMatch) {
      titles.set(titleMatch[1], titleMatch[2].trim());
    }
  }

  const stations = [];
  const sortedKeys = Array.from(files.keys()).sort((a, b) => Number(a) - Number(b));
  for (const key of sortedKeys) {
    const station = parseCustomStreamUrl(files.get(key), titles.get(key) || '');
    if (station) stations.push(station);
  }
  return stations;
}

function parseM3uText(lines) {
  const stations = [];
  let pendingName = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (/^#EXTINF:/i.test(line)) {
        const commaIdx = line.indexOf(',');
        pendingName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
      }
      continue;
    }

    const station = parseCustomStreamUrl(line, pendingName);
    pendingName = '';
    if (station) stations.push(station);
  }

  return stations;
}

/**
 * Parse `.m3u`, `.m3u8`, or `.pls` playlist text into validated station objects.
 */
export function parsePlaylistText(text) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const looksLikePls = lines.some((l) => /^\s*\[playlist\]\s*$/i.test(l) || /^\s*File\d+\s*=/i.test(l));
  const rawStations = looksLikePls ? parsePlsText(lines) : parseM3uText(lines);

  const seen = new Set();
  const deduped = [];
  for (const station of rawStations) {
    if (seen.has(station.stationuuid)) continue;
    seen.add(station.stationuuid);
    deduped.push(station);
  }
  return deduped;
}

/**
 * Export an array of station objects to a valid `#EXTM3U` playlist string.
 */
export function exportStationsToM3u(stations = []) {
  const lines = ['#EXTM3U'];
  for (const station of stations || []) {
    const url = String(station?.url_resolved || station?.url || '').trim();
    if (!url) continue;
    const cleanName = String(station?.name || 'Unnamed Station')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    lines.push(`#EXTINF:-1,${cleanName}`);
    lines.push(url);
  }
  return `${lines.join('\n')}\n`;
}
