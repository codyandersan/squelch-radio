/**
 * Frugal Now-Playing metadata poller.
 * - Polls Worker /api/now-playing every 15s while playing (35s in background tab).
 * - Uses 5-state broadcast classification ('song' | 'show' | 'ad' | 'talk' | 'live')
 *   with station tag priors, fuzzy station-ID detection, and per-station overrides.
 * - Anti-flicker hysteresis + session per-station slogan memory.
 * - Optional ultra-low-token AI fallback (Cloudflare Workers AI / Gemini Flash-Lite)
 *   invoked ONLY on genuinely ambiguous titles and cached for 7 days.
 */

import { CONFIG } from '../config.js';
import {
  classifyBroadcast,
  cleanRawStreamTitle,
  looksLikeUnhandledMetadata,
  parseTrackString,
} from '../utils/textClean.js';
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
  let aiAbortController = null;
  let lastSupported = true;
  let lastUnsupportedUuid = null;
  let processSeq = 0;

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

  function cancelAiInFlight() {
    if (aiAbortController) {
      aiAbortController.abort();
      aiAbortController = null;
    }
  }

  function scheduleNext() {
    clearTimer();
    if (!isPlaying || !activeStation) return;

    const baseInterval = document.hidden
      ? CONFIG.polling.backgroundIntervalMs || 35_000
      : CONFIG.polling.intervalMs;

    const backoff =
      consecutiveFailures > 0
        ? Math.min(
            baseInterval * CONFIG.polling.backoffMultiplier ** consecutiveFailures,
            CONFIG.polling.maxBackoffMs,
          )
        : baseInterval;

    timerId = setTimeout(pollOnce, backoff);
  }

  function isAmbiguousForAi(final, art, rawTitle) {
    const trimmed = String(rawTitle || '').trim();
    if (trimmed.length < 3) return false;
    // Never waste tokens on already-found songs, explicit iHeart spots, or empty/station-ID/ad strings
    if (art.status === 'found') return false;
    if (final.structured?.songSpot) return false;
    if (final.reason === 'empty-on-music-station' || final.reason === 'empty-on-talk-station') return false;
    if (final.reason === 'unhandled-metadata') return false;
    if (
      final.reason === 'station-slogan' ||
      final.reason === 'equals-station' ||
      final.reason === 'station-id-slogan-pair' ||
      final.reason === 'trailing-station-id' ||
      final.reason === 'repeated-station-slogan'
    ) {
      return false;
    }
    if (final.reason === 'spot-block-marker') {
      return false;
    }

    // Ambiguous cases where a tiny LLM adds real value:
    // 1. Heuristic ad / duplicate-halves false positives (let AI verify before dropping real songs)
    if (final.reason === 'ad-or-corporate-pattern' || final.reason === 'duplicate-halves-no-art') {
      return true;
    }
    // 2. Heuristic show/mix matches (except repeat or explicit station-prefixed show)
    if (
      final.kind === 'show' &&
      !final.isRepeat &&
      (final.reason === 'mix-or-set-pattern' || final.reason === 'show-mix-unsplit')
    ) {
      return true;
    }
    // 3. Keyword-based talk matches only (not empty-ICY / talk-prior / channel-talk)
    if (final.kind === 'talk' && typeof final.reason === 'string' && final.reason.startsWith('keyword:')) {
      return true;
    }
    // 4. Unsplit string on music station
    if (final.kind === 'live' && final.title) return true;
    // 5. Split string without confirmed artwork (could be Bollywood "Film - Song" or local sponsor ad)
    if (final.kind === 'song' && art.status === 'not-found') return true;
    if (final.kind === 'song' && art.status !== 'found' && !final.structured?.songSpot) return true;
    return false;
  }

  async function processRawTitle(rawTitle, { supported = true, stationHeaders = null, forceEmit = false } = {}) {
    if (!activeStation) return;
    const seq = ++processSeq;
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
        confidence: null,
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

    const isRescuableRejection =
      (pre.reason === 'ad-or-corporate-pattern' ||
        pre.reason === 'duplicate-halves-no-art' ||
        pre.reason === 'structured-spot:F' ||
        (typeof pre.reason === 'string' && pre.reason.startsWith('keyword:'))) &&
      pre.reason !== 'spot-block-marker';

    const shouldLookupArt =
      (pre.kind === 'song' ||
        (pre.kind === 'live' && pre.title && pre.title.length >= 3) ||
        isRescuableRejection) &&
      override !== 'talk' &&
      override !== 'show' &&
      override !== 'ad';

    let art = { status: 'none', artworkUrl: null, source: null };
    if (shouldLookupArt) {
      let artArtist = pre.artist;
      let artTitle = pre.title;
      if (isRescuableRejection && !artTitle) {
        const cleanedForArt = cleanRawStreamTitle(rawTitle, station.name);
        const parsedForArt = parseTrackString(cleanedForArt);
        artArtist = parsedForArt.artist;
        artTitle = parsedForArt.title || cleanedForArt;
      }
      art = await lookupSongArtwork(artArtist, artTitle, {
        workerBaseUrl: getWorkerUrl(),
        dataSaver: isDataSaver(),
        directArtUrl: pre.structured?.amgArtworkUrl || '',
      });
    }

    if (seq !== processSeq || !activeStation || activeStation.stationuuid !== station.stationuuid) return;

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
    if (override === 'auto' && final.kind === 'song' && art.status !== 'found') {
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
    } else if (final.kind === 'song' && art.status === 'found') {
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
      album: art.album || '',
      durationSec: art.durationMs ? Math.round(art.durationMs / 1000) : 0,
      raw: rawTitle,
      artworkUrl: final.kind === 'song' ? art.artworkUrl || null : null,
      artworkSource: art.source || null,
      artworkStatus: art.status,
      appleTrackId: final.kind === 'song' ? art.trackId || '' : '',
      trackViewUrl: final.kind === 'song' ? art.trackViewUrl || '' : '',
      deepLinks: final.kind === 'song' && art.deepLinks ? { ...art.deepLinks } : null,
      isRepeat: final.isRepeat,
      songSpot: final.structured?.songSpot || '',
      confidence: null,
      override,
      stationHeaders,
    };
    lastEmittedMeta = meta;
    onUpdate(meta);

    // Pass 3 (Non-blocking AI refinement): ONLY if AI enabled, not Data Saver, override is auto, and title is ambiguous
    const aiCfg = (getAiConfig && getAiConfig()) || { enabled: false, provider: 'auto' };
    if (aiCfg.enabled && !isDataSaver() && override === 'auto' && isAmbiguousForAi(final, art, rawTitle)) {
      cancelAiInFlight();
      const aiController = new AbortController();
      aiAbortController = aiController;

      const aiRes = await classifyTitleWithAi({
        workerBaseUrl: getWorkerUrl(),
        stationName: station.name,
        stationTags: station.tags,
        icyName,
        rawTitle,
        provider: aiCfg.provider || 'auto',
        needsExtraction: !final.artist || final.kind !== 'song',
        signal: aiController.signal,
      });

      if (aiAbortController === aiController) aiAbortController = null;
      if (
        !aiRes ||
        seq !== processSeq ||
        !activeStation ||
        activeStation.stationuuid !== station.stationuuid ||
        lastRawTitle !== rawTitle
      ) {
        return;
      }

      const forcedGarbage =
        Boolean(aiRes.isGarbage) ||
        (aiRes.kind === 'song' && looksLikeUnhandledMetadata(aiRes.title || final.title));

      let aiArt = art;
      if (!forcedGarbage && aiRes.kind === 'song' && art.status !== 'found') {
        const qArtist = aiRes.artist || final.artist || '';
        const qTitle = aiRes.title || aiRes.artworkQuery || final.title || '';
        if (qTitle) {
          aiArt = await lookupSongArtwork(qArtist, qTitle, {
            workerBaseUrl: getWorkerUrl(),
            dataSaver: isDataSaver(),
          });
        }
      }

      if (
        seq !== processSeq ||
        !activeStation ||
        activeStation.stationuuid !== station.stationuuid ||
        lastRawTitle !== rawTitle
      ) {
        return;
      }

      const nextKind = forcedGarbage ? 'live' : aiRes.kind;
      const nextArtist = forcedGarbage
        ? ''
        : nextKind === 'song'
          ? aiRes.artist || final.artist || aiArt.matchedArtist || ''
          : nextKind === 'show' || nextKind === 'talk'
            ? aiRes.artist || final.artist || ''
            : '';
      const nextTitle = forcedGarbage
        ? ''
        : nextKind === 'song'
          ? aiRes.title || final.title || aiArt.matchedTitle || ''
          : nextKind === 'show' || nextKind === 'talk'
            ? aiRes.title || final.title || ''
            : nextKind === 'live'
              ? aiRes.title || ''
              : '';
      const nextArtworkUrl = forcedGarbage
        ? null
        : nextKind === 'song'
          ? aiArt.artworkUrl || null
          : null;
      if (!forcedGarbage && nextKind === 'song' && !nextTitle && !nextArtworkUrl) {
        return;
      }

      if (nextKind === 'song') {
        bumperHoldRemaining = CONFIG.polling.bumperHoldPolls ?? 1;
      } else {
        bumperHoldRemaining = 0;
      }

      const upgraded = {
        ...meta,
        kind: nextKind,
        reason: `ai:${aiRes.provider}`,
        artist: nextArtist,
        title: nextTitle,
        album: forcedGarbage ? '' : aiArt.album || meta.album || '',
        durationSec: forcedGarbage
          ? 0
          : aiArt.durationMs
            ? Math.round(aiArt.durationMs / 1000)
            : meta.durationSec || 0,
        isRepeat: forcedGarbage ? false : aiRes.isRepeat || meta.isRepeat,
        artworkUrl: nextArtworkUrl,
        artworkSource: forcedGarbage ? null : aiArt.source || meta.artworkSource,
        artworkStatus: forcedGarbage ? 'none' : aiArt.status,
        appleTrackId: !forcedGarbage && nextKind === 'song' ? aiArt.trackId || meta.appleTrackId || '' : '',
        trackViewUrl: !forcedGarbage && nextKind === 'song' ? aiArt.trackViewUrl || meta.trackViewUrl || '' : '',
        deepLinks:
          !forcedGarbage && nextKind === 'song' && (aiArt.deepLinks || meta.deepLinks)
            ? { ...(meta.deepLinks || {}), ...(aiArt.deepLinks || {}) }
            : null,
        confidence: aiRes.confidence ?? null,
        probabilities: aiRes.probabilities ?? null,
        isGarbage: Boolean(aiRes.isGarbage),
      };
      lastEmittedMeta = upgraded;
      onUpdate(upgraded);
    }
  }

  async function pollOnce() {
    if (!isPlaying || !activeStation) return;
    if (lastUnsupportedUuid === activeStation.stationuuid) return;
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
        lastSupported = false;
        lastUnsupportedUuid = station.stationuuid;
        await processRawTitle('', { supported: false, stationHeaders: lastStationHeaders });
        clearTimer();
        return;
      }

      lastSupported = true;
      lastUnsupportedUuid = null;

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
          confidence: null,
          override: (getStationOverride && getStationOverride(station.stationuuid)) || 'auto',
          workerError: true,
        });
      }
    } finally {
      if (
        consecutiveFailures < CONFIG.polling.maxConsecutiveFailures &&
        activeStation &&
        lastUnsupportedUuid !== activeStation.stationuuid
      ) {
        scheduleNext();
      }
    }
  }

  function onVisibilityChange() {
    if (!document.hidden && isPlaying && activeStation && lastUnsupportedUuid !== activeStation.stationuuid) {
      pollOnce();
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);

  return {
    start(station) {
      processSeq += 1;
      activeStation = station;
      isPlaying = true;
      consecutiveFailures = 0;
      lastRawTitle = null;
      lastStationHeaders = null;
      lastEmittedMeta = null;
      bumperHoldRemaining = 0;
      lastSupported = true;
      lastUnsupportedUuid = null;
      clearTimer();
      cancelInFlight();
      cancelAiInFlight();
      pollOnce();
    },
    stop() {
      processSeq += 1;
      isPlaying = false;
      clearTimer();
      cancelInFlight();
      cancelAiInFlight();
    },
    reclassify() {
      if (activeStation && (lastRawTitle !== null || !lastSupported)) {
        processRawTitle(lastRawTitle || '', {
          supported: lastSupported,
          stationHeaders: lastStationHeaders,
          forceEmit: true,
        });
      }
    },
    pushHlsMetadata(rawTitle) {
      if (!activeStation || !rawTitle || rawTitle === lastRawTitle) return;
      lastRawTitle = rawTitle;
      lastSupported = true;
      lastUnsupportedUuid = null;
      clearTimer();
      processRawTitle(rawTitle, { supported: true });
    },
    resumeIfUnreachable() {
      if (
        isPlaying &&
        activeStation &&
        lastUnsupportedUuid !== activeStation.stationuuid &&
        consecutiveFailures >= CONFIG.polling.maxConsecutiveFailures
      ) {
        consecutiveFailures = 0;
        clearTimer();
        pollOnce();
        return true;
      }
      return false;
    },
    destroy() {
      processSeq += 1;
      clearTimer();
      cancelInFlight();
      cancelAiInFlight();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
