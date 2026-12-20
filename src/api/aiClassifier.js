/**
 * Client-side AI metadata classifier helper with aggressive localStorage caching.
 * Calls Worker /api/classify (Cloudflare Workers AI or Gemini Flash-Lite) ONLY for ambiguous titles.
 */

import { readStorage, writeStorage } from '../utils/storage.js';

const AI_CACHE_KEY = 'signal_ai_cache_v1';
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
}) {
  const base = (workerBaseUrl || '').replace(/\/+$/, '');
  const trimmed = String(rawTitle || '').trim();
  if (!base || trimmed.length < 3) return null;

  const cacheKey = `${provider}|${String(stationName || '').toLowerCase()}|${trimmed.toLowerCase()}`;
  const cache = loadCache();
  if (cache[cacheKey]) {
    return { ...cache[cacheKey], fromCache: true };
  }

  try {
    const params = new URLSearchParams({
      station: String(stationName || '').slice(0, 80),
      tags: (stationTags || []).slice(0, 5).join(',').slice(0, 80),
      icy: String(icyName || '').slice(0, 60),
      raw: trimmed.slice(0, 140),
      provider,
    });
    const res = await fetch(`${base}/api/classify?${params.toString()}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.ok || !data.kind) return null;

    const entry = {
      kind: data.kind,
      artist: data.artist || '',
      title: data.title || '',
      isRepeat: Boolean(data.isRepeat),
      artworkQuery: data.artworkQuery || '',
      provider: data.provider || provider,
    };
    cache[cacheKey] = entry;
    saveCache(cache);
    return { ...entry, fromCache: false };
  } catch {
    return null;
  }
}
