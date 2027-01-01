/**
 * Edge feature clients for Worker endpoints:
 * - /api/track-links  (Direct YouTube Music track link lookup)
 * - /api/liner-notes  (AI station/track liner notes)
 * - /api/vibe-match   (AI natural-language vibe -> filter query)
 * - Live Preview Prober (lazy, low-concurrency ICY preview for visible cards)
 */

import { classifyBroadcast } from '../utils/textClean.js';

const linerNotesCache = new Map();
const trackLinksCache = new Map();

function cleanBaseUrl(workerBaseUrl) {
  return String(workerBaseUrl || '').trim().replace(/\/+$/, '');
}

function normalizeKeyPart(val) {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function setBoundedCache(map, key, value, maxSize = 200) {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Resolve direct YouTube Music track link via Worker `/api/track-links`
 * (zero-key InnerTube Songs search, edge-cached 7 days + bounded in-memory cache).
 */
export async function fetchTrackDeepLinks({ workerBaseUrl, artist, title } = {}) {
  const base = cleanBaseUrl(workerBaseUrl);
  const normArtist = normalizeKeyPart(artist);
  const normTitle = normalizeKeyPart(title);
  if (!base || !normArtist || !normTitle) {
    return { found: false, links: null };
  }

  const cacheKey = `${normArtist}::${normTitle}`;
  if (trackLinksCache.has(cacheKey)) {
    return trackLinksCache.get(cacheKey);
  }

  try {
    const params = new URLSearchParams({
      artist: String(artist || '').trim().slice(0, 120),
      title: String(title || '').trim().slice(0, 140),
    });
    const res = await fetch(`${base}/api/track-links?${params.toString()}`);
    if (!res.ok) return { found: false, links: null };
    const data = await res.json();
    const links = data?.links && typeof data.links === 'object' ? data.links : null;
    const result = data?.found && links ? { found: true, links } : { found: false, links: null };
    setBoundedCache(trackLinksCache, cacheKey, result, 200);
    return result;
  } catch {
    return { found: false, links: null };
  }
}

/**
 * Fetch AI liner notes from Worker `/api/liner-notes`.
 * Cached in memory per normalized request key.
 */
export async function fetchLinerNotes({
  workerBaseUrl,
  station,
  artist,
  title,
  tags = [],
  provider = 'auto',
} = {}) {
  const base = cleanBaseUrl(workerBaseUrl);
  if (!base) return null;

  const stationName = typeof station === 'string' ? station : station?.name || '';
  const tagsList = Array.isArray(tags)
    ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6)
    : String(tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 6);

  const cacheKey = [
    normalizeKeyPart(provider || 'auto'),
    normalizeKeyPart(stationName),
    normalizeKeyPart(artist),
    normalizeKeyPart(title),
    tagsList.map(normalizeKeyPart).join(','),
  ].join('::');

  if (linerNotesCache.has(cacheKey)) {
    return linerNotesCache.get(cacheKey);
  }

  try {
    const params = new URLSearchParams({
      station: String(stationName || '').slice(0, 80),
      artist: String(artist || '').slice(0, 100),
      title: String(title || '').slice(0, 120),
      tags: tagsList.join(',').slice(0, 100),
      provider: String(provider || 'auto'),
    });
    const res = await fetch(`${base}/api/liner-notes?${params.toString()}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.ok) return null;

    const result = {
      ok: true,
      blurb: String(data.blurb || '').trim(),
      moodTags: Array.isArray(data.moodTags) ? data.moodTags : [],
      provider: data.provider || provider || 'auto',
    };
    setBoundedCache(linerNotesCache, cacheKey, result, 150);
    return result;
  } catch {
    return null;
  }
}

/**
 * Translate a natural-language vibe query into station filters via Worker `/api/vibe-match`.
 */
export async function fetchVibeMatch({ workerBaseUrl, query, provider = 'auto' } = {}) {
  const base = cleanBaseUrl(workerBaseUrl);
  const trimmed = String(query || '').trim();
  if (!base || !trimmed) {
    return { ok: false, error: !base ? 'Worker URL not configured.' : 'Please enter a vibe description.' };
  }

  try {
    const params = new URLSearchParams({
      q: trimmed.slice(0, 180),
      provider: String(provider || 'auto'),
    });
    const res = await fetch(`${base}/api/vibe-match?${params.toString()}`);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      return {
        ok: false,
        error: (data && data.error) || `Vibe match unavailable (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      tag: data.tag || '',
      countrycode: data.countrycode || '',
      language: data.language || '',
      codec: data.codec || '',
      bitrateMin: Number(data.bitrateMin) || 0,
      note: data.note || '',
      accentHex: data.accentHex || '',
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to reach vibe match service.' };
  }
}

const PROBE_TTL_MS = 90_000;
const MAX_PROBES_PER_BATCH = 6;
const MAX_CONCURRENCY = 2;

function isHlsStation(station) {
  if (!station) return false;
  if (station.hls) return true;
  return /\.m3u8(\?|$)/i.test(String(station.url_resolved || station.url || ''));
}

function formatPreviewLabel(classified) {
  if (!classified) return '';
  if (classified.kind === 'song') {
    const artist = String(classified.artist || '').trim();
    const title = String(classified.title || '').trim();
    if (artist && title) return `${artist} — ${title}`;
    return title || artist || '';
  }
  if (classified.kind === 'show') {
    return String(classified.title || '').trim();
  }
  if (classified.kind === 'talk') {
    return String(classified.title || '').trim() || 'Live talk';
  }
  if (classified.kind === 'ad') {
    return 'Ad break';
  }
  return '';
}

/**
 * Lazy live-preview prober for visible station cards.
 * Strict max concurrency of 2, capped at 6 non-HLS stations per call, 90s per-station cooldown.
 */
export function createLivePreviewProber({
  getWorkerUrl,
  isDataSaver,
  getStationOverride = () => 'auto',
  onTrack,
} = {}) {
  const lastProbedAt = new Map();
  const activeControllers = new Set();
  let runToken = 0;

  function cancel() {
    runToken += 1;
    for (const controller of activeControllers) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    activeControllers.clear();
  }

  async function probeStations(stations = []) {
    if (!Array.isArray(stations) || stations.length === 0) return;
    if (typeof isDataSaver === 'function' && isDataSaver()) return;
    if (typeof document !== 'undefined' && document.hidden) return;

    const base = cleanBaseUrl(typeof getWorkerUrl === 'function' ? getWorkerUrl() : '');
    if (!base) return;

    const now = Date.now();
    const targets = [];
    for (const station of stations) {
      if (targets.length >= MAX_PROBES_PER_BATCH) break;
      if (!station || !station.stationuuid || !station.url_resolved) continue;
      if (isHlsStation(station)) continue;
      const last = lastProbedAt.get(station.stationuuid) || 0;
      if (now - last < PROBE_TTL_MS) continue;
      targets.push(station);
    }

    if (targets.length === 0) return;

    cancel();
    const currentRun = ++runToken;
    let nextIdx = 0;

    async function worker() {
      while (currentRun === runToken) {
        if (typeof document !== 'undefined' && document.hidden) return;
        const idx = nextIdx++;
        if (idx >= targets.length) return;
        const station = targets[idx];
        lastProbedAt.set(station.stationuuid, Date.now());

        const controller = new AbortController();
        activeControllers.add(controller);

        try {
          const res = await fetch(
            `${base}/api/now-playing?url=${encodeURIComponent(station.url_resolved)}`,
            { signal: controller.signal },
          );
          if (!res.ok || currentRun !== runToken) continue;
          const data = await res.json();
          if (currentRun !== runToken || !data || !data.supported || !data.rawTitle) continue;

          const override =
            typeof getStationOverride === 'function'
              ? getStationOverride(station.stationuuid) || 'auto'
              : 'auto';
          const classified = classifyBroadcast({
            raw: data.rawTitle,
            stationName: station.name || '',
            icyName: data.stationHeaders?.icyName || '',
            stationTags: station.tags || [],
            override,
          });
          const label = formatPreviewLabel(classified);
          if (label && typeof onTrack === 'function') {
            onTrack(station.stationuuid, {
              kind: classified.kind,
              label,
              rawTitle: data.rawTitle,
              artist: classified.artist || '',
              title: classified.title || '',
            });
          }
        } catch (err) {
          if (err?.name === 'AbortError') {
            lastProbedAt.delete(station.stationuuid);
            return;
          }
          // Ignore individual probe errors
        } finally {
          activeControllers.delete(controller);
        }
      }
    }

    const workers = [];
    const count = Math.min(MAX_CONCURRENCY, targets.length);
    for (let i = 0; i < count; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
  }

  return {
    probeStations,
    cancel,
  };
}
