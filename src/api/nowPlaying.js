/**
 * Frugal Now-Playing metadata poller.
 * - Polls Worker /api/now-playing every 15s ONLY while playing AND tab is visible.
 * - Uses 5-state broadcast classification ('song' | 'show' | 'ad' | 'talk' | 'live')
 *   with station tag priors, fuzzy station-ID detection, and per-station overrides.
 * - Anti-flicker hysteresis + session per-station slogan memory.
 * - Optional ultra-low-token AI fallback (Cloudflare Workers AI / Gemini Flash-Lite)
 *   invoked ONLY on genuinely ambiguous titles and cached for 7 days.
 */

import { CONFIG } from '../config.js';
import { classifyBroadcast } from '../utils/textClean.js';
import { lookupSongArtwork } from './artwork.js';
import { classifyTitleWithAi } from './aiClassifier.js';

export function createNowPlayingController({
  getWorkerUrl,
  isDataSaver,
  getStationOverride,
  getAiConfig,
  onUpdate,
}) {
  let activeStation = null;
  let isPlaying = false;
  let timerId = null;
  let consecutiveFailures = 0;
  let lastRawTitle = null;
  let lastStationHeaders = null;
  let inFlightController = null;

  // Anti-flicker hysteresis state (per active station)
  let lastEmittedMeta = null;
  let bumperHoldRemaining = 0;

  // Session per-station slogan memory
  const stationSloganMemory = new Map();

  function recordNonArtworkReturn(stationuuid, rawTitle) {
    const key = String(rawTitle || '').trim().toLowerCase();
    if (!key) return 0;
    let mem = stationSloganMemory.get(stationuuid);
    if (!mem) {
      mem = { lastKey: '', counts: new Map() };
      stationSloganMemory.set(stationuuid, mem);
    }
    if (mem.lastKey !== key) {
      const nextCount = (mem.counts.get(key) || 0) + 1;
      mem.counts.set(key, nextCount);
      mem.lastKey = key;
      return nextCount;
    }
    return mem.counts.get(key) || 1;
  }

  function clearTimer() {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  function cancelInFlight() {
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = null;
    }
  }

  function scheduleNext() {
    clearTimer();
    if (!isPlaying || !activeStation || document.hidden) return;
    if (activeStation.hls && consecutiveFailures >= 1) return;

    const backoff =
      consecutiveFailures > 0
        ? Math.min(
            CONFIG.polling.intervalMs * CONFIG.polling.backoffMultiplier ** consecutiveFailures,
            CONFIG.polling.maxBackoffMs,
          )
        : CONFIG.polling.intervalMs;

    timerId = setTimeout(pollOnce, backoff);
  }

  function isAmbiguousForAi(final, art, rawTitle) {
    const trimmed = String(rawTitle || '').trim();
    if (trimmed.length < 3) return false;
    // Never waste tokens on already-matched songs, explicit iHeart spots, or empty/URL strings
    if (art.status === 'matched') return false;
    if (final.structured?.songSpot) return false;
    if (final.reason === 'empty-music-prior' || final.reason === 'empty-talk-prior') return false;
    if (final.reason === 'station-slogan-or-id' || final.reason === 'repeated-station-slogan') return false;
    if (final.reason === 'spot-block-or-ad') return false;

    // Ambiguous cases where a tiny LLM adds real value:
    // 1. Unsplit string on music or talk station
    if (final.kind === 'live' && final.title) return true;
    if (final.reason === 'unsplit-talk-prior') return true;
    // 2. Split string with no artwork hit (could be Bollywood "Film - Song" or local sponsor ad)
    if (final.kind === 'song' && art.status === 'not-found') return true;
    return false;
  }

  async function processRawTitle(rawTitle, { supported = true, stationHeaders = null, forceEmit = false } = {}) {
    if (!activeStation) return;
    const station = activeStation;
    const override = (getStationOverride && getStationOverride(station.stationuuid)) || 'auto';
    const icyName = stationHeaders?.icyName || '';

    if (!supported) {
      const meta = {
        stationuuid: station.stationuuid,
        kind: 'no-meta',
        reason: 'icy-unsupported',
        artist: '',
        title: '',
        raw: '',
        artworkUrl: null,
        artworkStatus: 'none',
        isRepeat: false,
        override,
        stationHeaders,
      };
      lastEmittedMeta = meta;
      onUpdate(meta);
      return;
    }

    // Pass 1: fast heuristic classification before artwork lookup
    const pre = classifyBroadcast({
      raw: rawTitle,
      stationName: station.name,
      icyName,
      stationTags: station.tags,
      artworkStatus: 'none',
      override,
    });

    const shouldLookupArt =
      (pre.kind === 'song' || (pre.kind === 'live' && pre.title && pre.title.length >= 3)) &&
      pre.kind !== 'ad' &&
      override !== 'talk' &&
      override !== 'show' &&
      override !== 'ad';

    let art = { status: 'none', artworkUrl: null, source: null };
    if (shouldLookupArt) {
      art = await lookupSongArtwork(pre.artist, pre.title, {
        workerBaseUrl: getWorkerUrl(),
        dataSaver: isDataSaver(),
        directArtUrl: pre.structured?.amgArtworkUrl || '',
      });
    }

    if (!activeStation || activeStation.stationuuid !== station.stationuuid) return;

    // Pass 2: final local classification incorporating artwork bonus
    let final = classifyBroadcast({
      raw: rawTitle,
      stationName: station.name,
      icyName,
      stationTags: station.tags,
      artworkStatus: art.status,
      override,
    });

    // Per-station slogan memory
    if (override === 'auto' && final.kind === 'song' && art.status !== 'matched') {
      const seenCount = recordNonArtworkReturn(station.stationuuid, rawTitle);
      if (seenCount >= 3) {
        final = {
          ...final,
          kind: 'live',
          reason: 'repeated-station-slogan',
          artist: '',
          title: '',
        };
      }
    } else if (final.kind === 'song' && art.status === 'matched') {
      const mem = stationSloganMemory.get(station.stationuuid);
      if (mem) mem.lastKey = String(rawTitle || '').trim().toLowerCase();
    }

    // Anti-flicker hysteresis
    if (
      !forceEmit &&
      override === 'auto' &&
      final.kind === 'live' &&
      lastEmittedMeta &&
      lastEmittedMeta.stationuuid === station.stationuuid &&
      lastEmittedMeta.kind === 'song' &&
      bumperHoldRemaining > 0
    ) {
      bumperHoldRemaining -= 1;
      return;
    }

    if (final.kind === 'song') {
      bumperHoldRemaining = CONFIG.polling.bumperHoldPolls ?? 1;
    } else {
      bumperHoldRemaining = 0;
    }

    const meta = {
      stationuuid: station.stationuuid,
      kind: final.kind,
      reason: final.reason,
      artist: final.artist || (final.kind === 'song' ? art.matchedArtist || '' : ''),
      title: final.title || (final.kind === 'song' ? art.matchedTitle || '' : ''),
      raw: rawTitle,
      artworkUrl: final.kind === 'song' ? art.artworkUrl || null : null,
      artworkSource: art.source || null,
      artworkStatus: art.status,
      isRepeat: final.isRepeat,
      songSpot: final.structured?.songSpot || '',
      override,
      stationHeaders,
    };
    lastEmittedMeta = meta;
    onUpdate(meta);

    // Pass 3 (Non-blocking AI refinement): ONLY if AI enabled, not Data Saver, override is auto, and title is ambiguous
    const aiCfg = (getAiConfig && getAiConfig()) || { enabled: false, provider: 'auto' };
    if (aiCfg.enabled && !isDataSaver() && override === 'auto' && isAmbiguousForAi(final, art, rawTitle)) {
      const aiRes = await classifyTitleWithAi({
        workerBaseUrl: getWorkerUrl(),
        stationName: station.name,
        stationTags: station.tags,
        icyName,
        rawTitle,
        provider: aiCfg.provider || 'auto',
      });

      if (!aiRes || !activeStation || activeStation.stationuuid !== station.stationuuid || lastRawTitle !== rawTitle) {
        return;
      }

      let aiArt = art;
      if (aiRes.kind === 'song' && art.status !== 'matched') {
        const qArtist = aiRes.artist || '';
        const qTitle = aiRes.title || aiRes.artworkQuery || '';
        if (qTitle) {
          aiArt = await lookupSongArtwork(qArtist, qTitle, {
            workerBaseUrl: getWorkerUrl(),
            dataSaver: isDataSaver(),
          });
        }
      }

      if (!activeStation || activeStation.stationuuid !== station.stationuuid || lastRawTitle !== rawTitle) {
        return;
      }

      const upgraded = {
        ...meta,
        kind: aiRes.kind,
        reason: `ai:${aiRes.provider}`,
        artist: aiRes.artist || (aiRes.kind === 'song' ? aiArt.matchedArtist || '' : ''),
        title: aiRes.title || (aiRes.kind === 'song' ? aiArt.matchedTitle || '' : ''),
        isRepeat: aiRes.isRepeat || meta.isRepeat,
        artworkUrl: aiRes.kind === 'song' ? aiArt.artworkUrl || null : null,
        artworkSource: aiArt.source || meta.artworkSource,
        artworkStatus: aiArt.status,
      };
      lastEmittedMeta = upgraded;
      onUpdate(upgraded);
    }
  }

  async function pollOnce() {
    if (!isPlaying || !activeStation || document.hidden) return;
    const workerBase = (getWorkerUrl() || '').replace(/\/+$/, '');
    if (!workerBase) return;

    cancelInFlight();
    inFlightController = new AbortController();
    const station = activeStation;

    try {
      const res = await fetch(
        `${workerBase}/api/now-playing?url=${encodeURIComponent(station.url_resolved)}`,
        { signal: inFlightController.signal },
      );
      if (!res.ok) throw new Error(`Worker HTTP ${res.status}`);
      const data = await res.json();

      if (!activeStation || activeStation.stationuuid !== station.stationuuid) return;

      consecutiveFailures = 0;
      lastStationHeaders = data.stationHeaders || null;

      if (!data.supported) {
        await processRawTitle('', { supported: false, stationHeaders: lastStationHeaders });
        clearTimer();
        return;
      }

      if (data.rawTitle !== lastRawTitle || (bumperHoldRemaining === 0 && lastEmittedMeta?.raw !== data.rawTitle)) {
        lastRawTitle = data.rawTitle;
        await processRawTitle(data.rawTitle, { supported: true, stationHeaders: lastStationHeaders });
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      consecutiveFailures += 1;
      if (consecutiveFailures >= CONFIG.polling.maxConsecutiveFailures) {
        onUpdate({
          stationuuid: station.stationuuid,
          kind: 'no-meta',
          reason: 'worker-unreachable',
          artist: '',
          title: '',
          raw: '',
          artworkUrl: null,
          artworkStatus: 'error',
          isRepeat: false,
          override: (getStationOverride && getStationOverride(station.stationuuid)) || 'auto',
          workerError: true,
        });
      }
    } finally {
      if (consecutiveFailures < CONFIG.polling.maxConsecutiveFailures) {
        scheduleNext();
      }
    }
  }

  function onVisibilityChange() {
    if (document.hidden) {
      clearTimer();
      cancelInFlight();
    } else if (isPlaying && activeStation) {
      pollOnce();
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);

  return {
    start(station) {
      activeStation = station;
      isPlaying = true;
      consecutiveFailures = 0;
      lastRawTitle = null;
      lastStationHeaders = null;
      lastEmittedMeta = null;
      bumperHoldRemaining = 0;
      clearTimer();
      cancelInFlight();
      if (!document.hidden) {
        pollOnce();
      }
    },
    stop() {
      isPlaying = false;
      clearTimer();
      cancelInFlight();
    },
    reclassify() {
      if (activeStation && lastRawTitle !== null) {
        processRawTitle(lastRawTitle, {
          supported: true,
          stationHeaders: lastStationHeaders,
          forceEmit: true,
        });
      }
    },
    pushHlsMetadata(rawTitle) {
      if (!activeStation || !rawTitle || rawTitle === lastRawTitle) return;
      lastRawTitle = rawTitle;
      clearTimer();
      processRawTitle(rawTitle, { supported: true });
    },
    destroy() {
      clearTimer();
      cancelInFlight();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
