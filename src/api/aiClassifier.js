/**
 * Client-side AI metadata classifier helper with aggressive localStorage caching.
 * Calls Worker /api/classify (Cloudflare Workers AI or Gemini Flash-Lite) ONLY for ambiguous titles.
 */

import { readStorage, writeStorage } from '../utils/storage.js';

const AI_CACHE_KEY = 'signal_ai_cache_v2';
const AI_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 400;

let memCache = null;

function loadCache() {
  if (!memCache) {
    memCache = readStorage(AI_CACHE_KEY, {});
  }
  return memCache;
}

function saveCache(cache) {
  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys.slice(0, keys.length - MAX_CACHE_ENTRIES).forEach((k) => delete cache[k]);
  }
  memCache = cache;
  writeStorage(AI_CACHE_KEY, cache);
}

export function getAiCacheCount() {
  return Object.keys(loadCache()).length;
}

export function clearAiCache() {
  memCache = {};
  writeStorage(AI_CACHE_KEY, {});
}

export async function fetchAiStatus(workerBaseUrl) {
  const base = (workerBaseUrl || '').replace(/\/+$/, '');
  if (!base) {
    return {
      reachable: false,
      cloudflare: { configured: false, model: '' },
      gemini: { configured: false, model: '' },
    };
  }
  try {
    const res = await fetch(`${base}/api/ai-status`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { reachable: true, ...data };
  } catch {
    return {
      reachable: false,
      cloudflare: { configured: false, model: '' },
      gemini: { configured: false, model: '' },
    };
  }
}

export async function classifyTitleWithAi({
  workerBaseUrl,
  stationName,
  stationTags = [],
  icyName = '',
  rawTitle = '',
  provider = 'auto',
  needsExtraction = false,
  signal,
}) {
  const base = (workerBaseUrl || '').replace(/\/+$/, '');
  const trimmed = String(rawTitle || '').trim();
  if (!base || trimmed.length < 3) return null;

  const tagsKey = (stationTags || [])
    .slice(0, 5)
    .map((t) => String(t).toLowerCase().trim())
    .join(',');
  const icyKey = String(icyName || '').toLowerCase().trim();
  const extractKey = needsExtraction ? '1' : '0';
  const cacheKey = `${extractKey}|${provider}|${String(stationName || '').toLowerCase()}|${tagsKey}|${icyKey}|${trimmed.toLowerCase()}`;
  const cache = loadCache();
  const cached = cache[cacheKey];
  if (cached) {
    if (!cached.ts || Date.now() - cached.ts <= AI_CACHE_TTL_MS) {
      return { ...cached, fromCache: true };
    }
    delete cache[cacheKey];
    saveCache(cache);
  }

  try {
    const params = new URLSearchParams({
      station: String(stationName || '').slice(0, 80),
      tags: (stationTags || []).slice(0, 5).join(',').slice(0, 80),
      icy: String(icyName || '').slice(0, 60),
      raw: trimmed.slice(0, 140),
      provider,
    });
    if (needsExtraction) {
      params.set('extract', '1');
    }
    const res = await fetch(`${base}/api/classify?${params.toString()}`, { signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.ok || !data.kind) return null;

    const entry = {
      kind: data.kind,
      artist: data.artist || '',
      title: data.title || '',
      isRepeat: Boolean(data.isRepeat),
      artworkQuery: data.artworkQuery || '',
      confidence: typeof data.confidence === 'number' ? data.confidence : null,
      probabilities:
        data.probabilities && typeof data.probabilities === 'object' ? data.probabilities : null,
      isGarbage: Boolean(data.isGarbage),
      garbageProb: typeof data.garbageProb === 'number' ? data.garbageProb : null,
      provider: data.provider || provider,
      ts: Date.now(),
    };
    cache[cacheKey] = entry;
    saveCache(cache);
    return { ...entry, fromCache: false };
  } catch {
    return null;
  }
}
