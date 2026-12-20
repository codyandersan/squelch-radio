/**
 * Radio Browser API client (plain fetch, zero third-party wrapper).
 * - Discovers servers via https://all.api.radio-browser.info/json/servers
 * - Randomizes server order and fails over cleanly on network/HTTP error
 * - Re-fetches server list periodically
 * - Filters out dead stations (lastcheckok=1) and deduplicates near-identical stations
 * - Sends community click pings on play (/json/url/{stationuuid})
 */

import { CONFIG } from '../config.js';
import { createTtlCache } from '../utils/storage.js';
import { normalizeForCompare } from '../utils/textClean.js';

const facetCache = createTtlCache('signal_rb_facets_v1', {
  ttlMs: CONFIG.cache.directoryFacetsTtlMs,
  maxEntries: 20,
});

let serverPool = [];
let serverPoolFetchedAt = 0;
let activeServerIndex = 0;

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = CONFIG.radioBrowser.requestTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (options.signal) {
    options.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discover and randomize available Radio Browser HTTPS servers.
 */
export async function ensureServerPool(force = false) {
  const now = Date.now();
  if (!force && serverPool.length > 0 && now - serverPoolFetchedAt < CONFIG.radioBrowser.serverListRefreshMs) {
    return serverPool;
  }

  try {
    const res = await fetchWithTimeout(CONFIG.radioBrowser.serversEndpoint, {
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const list = await res.json();
      const hosts = list
        .map((item) => item?.name)
        .filter((name) => typeof name === 'string' && name.includes('.api.radio-browser.info'))
        .map((name) => `https://${name.replace(/^https?:\/\//, '')}`);

      const unique = [...new Set(hosts)];
      if (unique.length > 0) {
        serverPool = shuffle(unique);
        serverPoolFetchedAt = now;
        activeServerIndex = 0;
        return serverPool;
      }
    }
  } catch {
    // Fall back to curated server list below
  }

  if (serverPool.length === 0) {
    serverPool = shuffle(CONFIG.radioBrowser.fallbackServers);
    serverPoolFetchedAt = now;
    activeServerIndex = 0;
  }
  return serverPool;
}

/**
 * Perform a GET request against the Radio Browser server pool with automatic failover.
 */
async function rbFetchJson(path, { signal } = {}) {
  const servers = await ensureServerPool();
  let lastError = null;

  for (let attempt = 0; attempt < servers.length; attempt++) {
    const idx = (activeServerIndex + attempt) % servers.length;
    const base = servers[idx];
    try {
      const res = await fetchWithTimeout(`${base}${path}`, {
        signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${base}`);
      }
      activeServerIndex = idx;
      return await res.json();
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) {
        throw err;
      }
      lastError = err;
    }
  }

  throw lastError || new Error('All Radio Browser servers failed');
}

/**
 * Normalize a station record to the exact fields we care about.
 */
export function normalizeStation(raw) {
  return {
    stationuuid: raw.stationuuid,
    name: (raw.name || 'Unnamed Station').trim(),
    url_resolved: (raw.url_resolved || raw.url || '').trim(),
    favicon: (raw.favicon || '').trim(),
    homepage: (raw.homepage || '').trim(),
    tags: (raw.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 6),
    countrycode: (raw.countrycode || '').toUpperCase(),
    state: (raw.state || '').trim(),
    language: (raw.language || '').trim(),
    codec: (raw.codec || '').toUpperCase(),
    bitrate: Number(raw.bitrate) || 0,
    hls: Number(raw.hls) === 1,
    lastcheckok: Number(raw.lastcheckok) === 1,
    clickcount: Number(raw.clickcount) || 0,
    clicktrend: Number(raw.clicktrend) || 0,
    votes: Number(raw.votes) || 0,
    geo_lat: raw.geo_lat != null && raw.geo_lat !== '' ? Number(raw.geo_lat) : null,
    geo_long: raw.geo_long != null && raw.geo_long !== '' ? Number(raw.geo_long) : null,
  };
}

/**
 * Filter out dead stations (lastcheckok=1 only) and deduplicate near-identical stations
 * (same normalized url_resolved or near-identical name + countrycode).
 * Keeps the highest-ranked entry (preferring higher clickcount, then higher bitrate).
 */
export function filterAndDedupeStations(rawStations, { maxBitrate = 0 } = {}) {
  const seenUrls = new Map();
  const seenNames = new Map();
  const result = [];

  const normalized = (rawStations || [])
    .map(normalizeStation)
    .filter((s) => s.lastcheckok && s.url_resolved && /^https?:\/\//i.test(s.url_resolved));

  // If Data Saver is active, prefer stations at or below maxBitrate when available
  const pool =
    maxBitrate > 0
      ? normalized.filter((s) => s.bitrate === 0 || s.bitrate <= maxBitrate)
      : normalized;
  const workingList = pool.length >= 5 ? pool : normalized;

  for (const station of workingList) {
    const urlKey = station.url_resolved.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
    const nameKey = `${normalizeForCompare(station.name)}::${station.countrycode}`;

    const existingUrlIdx = seenUrls.get(urlKey);
    const existingNameIdx = nameKey.length > 4 ? seenNames.get(nameKey) : undefined;
    const dupIdx = existingUrlIdx !== undefined ? existingUrlIdx : existingNameIdx;

    if (dupIdx !== undefined) {
      const prev = result[dupIdx];
      // Replace if new candidate has a higher clickcount or equal clicks with better bitrate
      if (
        station.clickcount > prev.clickcount ||
        (station.clickcount === prev.clickcount && station.bitrate > prev.bitrate)
      ) {
        result[dupIdx] = station;
      }
      continue;
    }

    const idx = result.length;
    result.push(station);
    seenUrls.set(urlKey, idx);
    if (nameKey.length > 4) seenNames.set(nameKey, idx);
  }

  return result;
}

/**
 * Search / browse stations using Radio Browser /json/stations/search.
 */
export async function searchStations(params = {}, { signal, dataSaver = false } = {}) {
  const qs = new URLSearchParams();
  qs.set('hidebroken', 'true');
  qs.set('limit', String(params.limit || CONFIG.radioBrowser.defaultLimit));

  if (params.name) qs.set('name', params.name.trim());
  if (params.countrycode) qs.set('countrycode', params.countrycode.toUpperCase());
  if (params.language) qs.set('language', params.language.toLowerCase());
  if (params.tag) qs.set('tag', params.tag.toLowerCase());
  if (params.codec) qs.set('codec', params.codec.toUpperCase());
  if (params.bitrateMin) qs.set('bitrateMin', String(params.bitrateMin));

  const effectiveMaxBitrate =
    dataSaver && !params.bitrateMax
      ? CONFIG.audio.dataSaverMaxBitrate
      : params.bitrateMax || 0;
  if (effectiveMaxBitrate) qs.set('bitrateMax', String(effectiveMaxBitrate));

  if (params.has_geo_info) qs.set('has_geo_info', 'true');

  // Ordering: clicktrend (trending), votes (top voted), clickcount (popular), bitrate
  const order = params.order || 'clickcount';
  qs.set('order', order);
  qs.set('reverse', 'true');

  const raw = await rbFetchJson(`/json/stations/search?${qs.toString()}`, { signal });
  return filterAndDedupeStations(raw, { maxBitrate: dataSaver ? CONFIG.audio.dataSaverMaxBitrate : 0 });
}

/**
 * Fetch a single station by stable stationuuid (used for deep links ?station=<uuid>).
 */
export async function getStationByUuid(uuid) {
  if (!uuid) return null;
  const raw = await rbFetchJson(`/json/stations/byuuid/${encodeURIComponent(uuid)}`);
  const list = Array.isArray(raw) ? raw : [];
  return list[0] ? normalizeStation(list[0]) : null;
}

/**
 * Find stations near geographic coordinates (using browser geolocation + Haversine sort).
 */
export async function findStationsNear(lat, lon, { countrycode = '', signal, dataSaver = false } = {}) {
  const qs = new URLSearchParams({
    hidebroken: 'true',
    has_geo_info: 'true',
    order: 'clickcount',
    reverse: 'true',
    limit: '150',
  });
  if (countrycode) qs.set('countrycode', countrycode.toUpperCase());

  const raw = await rbFetchJson(`/json/stations/search?${qs.toString()}`, { signal });
  const stations = filterAndDedupeStations(raw, {
    maxBitrate: dataSaver ? CONFIG.audio.dataSaverMaxBitrate : 0,
  });

  const toRad = (d) => (d * Math.PI) / 180;
  const haversineKm = (aLat, aLon, bLat, bLon) => {
    const R = 6371;
    const dLat = toRad(bLat - aLat);
    const dLon = toRad(bLon - aLon);
    const x =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };

  return stations
    .filter((s) => Number.isFinite(s.geo_lat) && Number.isFinite(s.geo_long))
    .map((s) => ({ ...s, distanceKm: Math.round(haversineKm(lat, lon, s.geo_lat, s.geo_long)) }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, CONFIG.radioBrowser.defaultLimit);
}

/**
 * Community click ping — called once on every station play.
 */
export async function pingStationClick(stationuuid) {
  if (!stationuuid) return;
  try {
    await rbFetchJson(`/json/url/${encodeURIComponent(stationuuid)}`);
  } catch {
    // Non-blocking best-effort community telemetry
  }
}

/**
 * Fetch top countries, languages, tags, and codecs for filter dropdowns (cached 24h).
 */
export async function getDirectoryFacets() {
  const cached = facetCache.get('facets');
  if (cached) return cached;

  const [countries, languages, tags, codecs] = await Promise.all([
    rbFetchJson('/json/countries?order=stationcount&reverse=true&hidebroken=true&limit=80').catch(() => []),
    rbFetchJson('/json/languages?order=stationcount&reverse=true&hidebroken=true&limit=50').catch(() => []),
    rbFetchJson('/json/tags?order=stationcount&reverse=true&hidebroken=true&limit=60').catch(() => []),
    rbFetchJson('/json/codecs?order=stationcount&reverse=true&hidebroken=true&limit=15').catch(() => []),
  ]);

  const facets = {
    countries: countries
      .filter((c) => c.iso_3166_1 && c.stationcount > 10)
      .map((c) => ({ code: c.iso_3166_1.toUpperCase(), name: c.name, count: c.stationcount })),
    languages: languages
      .filter((l) => l.name && l.stationcount > 15)
      .map((l) => ({ name: l.name, count: l.stationcount })),
    tags: tags
      .filter((t) => t.name && t.stationcount > 30)
      .map((t) => ({ name: t.name, count: t.stationcount })),
    codecs: codecs
      .filter((c) => c.name && c.stationcount > 20)
      .map((c) => ({ name: c.name.toUpperCase(), count: c.stationcount })),
  };

  facetCache.set('facets', facets);
  return facets;
}
