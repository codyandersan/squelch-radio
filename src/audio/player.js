/**
 * Stable Radio Audio Engine (HTML5 Audio + lazy-loaded hls.js).
 * - Automatic http:// -> Worker /api/stream mixed-content proxy on HTTPS sites
 * - Monotonic playSessionId to ignore AbortError / stale load races on rapid station switching
 * - Buffering/stall watchdog with exponential backoff reconnect
 * - HLS ID3 timed metadata extraction (TIT2 / TPE1)
 * - Media Session API integration (lock-screen & notification controls)
 * - Sleep timer and daily listening stats
 */

import { CONFIG } from '../config.js';
import { readStorage, writeStorage } from '../utils/storage.js';

/**
 * Lightweight ID3v2 text frame parser for HLS timed metadata (FRAG_PARSING_METADATA).
 */
function extractId3Text(data) {
  if (!(data instanceof Uint8Array) || data.length < 10) return '';
  if (data[0] !== 0x49 || data[1] !== 0x44 || data[2] !== 0x33) return '';

  const majorVersion = data[3];
  const isSynchsafe = majorVersion === 4;
  const frames = {};
  let offset = 10;

  function decodeId3Payload(bytes, encoding) {
    try {
      if (encoding === 0x00) {
        return new TextDecoder('iso-8859-1', { fatal: false }).decode(bytes);
      }
      if (encoding === 0x01) {
        if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
          return new TextDecoder('utf-16be', { fatal: false }).decode(bytes.subarray(2));
        }
        if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
          return new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(2));
        }
        return new TextDecoder('utf-16le', { fatal: false }).decode(bytes);
      }
      if (encoding === 0x02) {
        return new TextDecoder('utf-16be', { fatal: false }).decode(bytes);
      }
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }

  while (offset + 10 < data.length) {
    const id = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;

    const size = isSynchsafe
      ? ((data[offset + 4] & 0x7f) << 21) |
        ((data[offset + 5] & 0x7f) << 14) |
        ((data[offset + 6] & 0x7f) << 7) |
        (data[offset + 7] & 0x7f)
      : (data[offset + 4] << 24) |
        (data[offset + 5] << 16) |
        (data[offset + 6] << 8) |
        data[offset + 7];

    offset += 10;
    if (size <= 0 || offset + size > data.length) break;

    if (id === 'TIT2' || id === 'TPE1' || id === 'TXXX') {
      const encoding = data[offset];
      const payload = data.subarray(offset + 1, offset + size);
      const text = decodeId3Payload(payload, encoding).replace(/\u0000/g, '').trim();
      if (text) frames[id] = text;
    }
    offset += size;
  }

  if (frames.TPE1 && frames.TIT2) return `${frames.TPE1} - ${frames.TIT2}`;
  return frames.TIT2 || frames.TXXX || '';
}

function inferArtworkMime(url) {
  if (!url) return 'image/jpeg';
  const clean = String(url).split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function isInterruptedPlayError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  const msg = String(err.message || '');
  return /interrupted by a new load|interrupted by a call to pause/i.test(msg);
}

function isSafariOrIos() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Android/i.test(ua);
  return isIos || isSafari;
}

export function createAudioPlayer({
  getWorkerUrl,
  onStateChange,
  onHlsMetadata,
  onPrevStation,
  onNextStation,
}) {
  const audio = new Audio();
  audio.preload = 'none';
  // Do NOT set audio.crossOrigin = 'anonymous' — most Icecast/Shoutcast servers omit CORS headers.

  let hlsInstance = null;
  let currentStation = null;
  let status = 'idle'; // idle | connecting | playing | buffering | paused | dead-air
  let errorDetail = '';
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let stallTimer = null;
  let healthyPlayTimer = null;
  let progressWatchdogId = null;
  let useProxy = false;
  let playSessionId = 0;
  let tearingDown = false;
  let pendingReconnectSuccess = false;

  // HLS recovery state (reset on fresh stream or sustained healthy playback)
  let hlsNetworkRecovered = false;
  let hlsMediaRecovered = false;
  let hlsMediaErrorCount = 0;

  // Progress-based stall watchdog state
  let lastProgressAt = null;
  let lastCurrentTime = 0;

  // Lightweight stream health metrics
  let connectStartedAt = null;
  let ttfaMs = null;
  let rebufferCount = 0;
  let reconnectSuccessCount = 0;
  let reconnectFailCount = 0;
  let deadAirCount = 0;
  let nonFatalHlsErrors = 0;

  function getHealthSnapshot() {
    return {
      ttfaMs,
      rebufferCount,
      reconnectSuccessCount,
      reconnectFailCount,
      deadAirCount,
      nonFatalHlsErrors,
    };
  }

  // Volume persistence
  const savedVol = readStorage('signal_volume_v1', 0.85);
  audio.volume = typeof savedVol === 'number' ? Math.max(0, Math.min(1, savedVol)) : 0.85;

  // Sleep timer state
  const SLEEP_FADE_MS = 15_000;
  let sleepEndsAt = null;
  let sleepMinutes = null;
  let sleepTimerId = null;
  let sleepFadeIntervalId = null;
  let sleepFading = false;
  let savedPreFadeVolume = null;
  let fadeWindowMs = SLEEP_FADE_MS;

  // Squelch fade state
  let squelchFadeIntervalId = null;
  let savedPreSquelchVolume = null;
  let squelched = false;

  // Listening stats ticker (records minutes played per YYYY-MM-DD)
  let statsIntervalId = null;
  let lastPlayingAt = null;

  function emit() {
    onStateChange({
      status,
      errorDetail,
      station: currentStation,
      volume: audio.volume,
      muted: audio.muted,
      usingProxy: useProxy,
      reconnectAttempts,
      health: getHealthSnapshot(),
      sleepEndsAt,
      sleepMinutes,
      sleepFading,
    });
  }

  function stopHealthyPlayTimer() {
    if (healthyPlayTimer) {
      clearTimeout(healthyPlayTimer);
      healthyPlayTimer = null;
    }
  }

  function stopProgressWatchdog() {
    if (progressWatchdogId) {
      clearInterval(progressWatchdogId);
      progressWatchdogId = null;
    }
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    stopHealthyPlayTimer();
    stopProgressWatchdog();
  }

  function teardownMedia() {
    tearingDown = true;
    try {
      destroyHls();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      // ignore teardown errors
    } finally {
      tearingDown = false;
    }
  }

  function destroyHls() {
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // ignore
      }
      hlsInstance = null;
    }
  }

  function flushListeningMinutes() {
    if (!lastPlayingAt || !currentStation) return;
    const elapsedMs = Date.now() - lastPlayingAt;
    const wholeMinutes = Math.floor(elapsedMs / 60_000);
    if (wholeMinutes <= 0) return;
    lastPlayingAt += wholeMinutes * 60_000;
    const today = new Date().toISOString().slice(0, 10);
    const stats = readStorage('signal_stats_v1', {});
    stats[today] = (stats[today] || 0) + wholeMinutes;
    const keys = Object.keys(stats).sort();
    if (keys.length > 60) {
      keys.slice(0, keys.length - 60).forEach((k) => delete stats[k]);
    }
    writeStorage('signal_stats_v1', stats);
  }

  function startStatsTicker() {
    if (!lastPlayingAt) lastPlayingAt = Date.now();
    if (statsIntervalId) return;
    statsIntervalId = setInterval(() => {
      if (status !== 'playing' || !currentStation) return;
      flushListeningMinutes();
    }, 60_000);
  }

  function stopStatsTicker() {
    flushListeningMinutes();
    lastPlayingAt = null;
    if (statsIntervalId) {
      clearInterval(statsIntervalId);
      statsIntervalId = null;
    }
  }

  function resolvePlaybackUrl(station, forceProxy) {
    const raw = station.url_resolved;
    const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
    const isHttpStream = /^http:\/\//i.test(raw);
    const workerBase = (getWorkerUrl() || '').replace(/\/+$/, '');

    if ((isHttpsPage && isHttpStream) || forceProxy) {
      if (workerBase) {
        useProxy = true;
        return `${workerBase}/api/stream?url=${encodeURIComponent(raw)}`;
      }
    }
    useProxy = false;
    return raw;
  }

  function armStallWatchdog(sessionId) {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (sessionId !== playSessionId) return;
      if (status === 'connecting' || status === 'buffering') {
        handleStreamFailure('Stream stalled while buffering.', sessionId);
      }
    }, CONFIG.audio.stallTimeoutMs);
  }

  function startProgressWatchdog(sessionId) {
    stopProgressWatchdog();
    lastCurrentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    lastProgressAt = Date.now();
    progressWatchdogId = setInterval(() => {
      if (sessionId !== playSessionId || status !== 'playing') {
        stopProgressWatchdog();
        return;
      }
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (cur !== lastCurrentTime) {
        lastCurrentTime = cur;
        lastProgressAt = Date.now();
      } else if (lastProgressAt && Date.now() - lastProgressAt >= CONFIG.audio.stallTimeoutMs) {
        stopProgressWatchdog();
        handleStreamFailure('Stream froze silently.', sessionId);
      }
    }, 2_000);
  }

  function startHealthyPlayTimer(sessionId) {
    stopHealthyPlayTimer();
    const healthyMs = CONFIG.audio.healthyPlayResetMs ?? 12_000;
    healthyPlayTimer = setTimeout(() => {
      healthyPlayTimer = null;
      if (sessionId !== playSessionId || status !== 'playing') return;
      reconnectAttempts = 0;
      hlsNetworkRecovered = false;
      hlsMediaRecovered = false;
      hlsMediaErrorCount = 0;
    }, healthyMs);
  }

  function handleStreamFailure(reason, sessionId = playSessionId) {
    if (sessionId !== playSessionId) return;
    if (!currentStation || status === 'paused' || status === 'idle') return;
    if (reconnectTimer) return; // Ignore duplicate/chained failures during retry wait

    clearTimers();
    // Tear down failing media BEFORE scheduling reconnect so chained error/ended events cannot cancel the timer
    teardownMedia();

    if (reconnectAttempts < CONFIG.audio.maxReconnectAttempts) {
      reconnectAttempts += 1;
      const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
      const isHttpStream = /^http:\/\//i.test(currentStation.url_resolved || '');
      const mustProxy = isHttpsPage && isHttpStream;
      const tryProxy = mustProxy || reconnectAttempts % 2 === 0;
      const maxDelay = CONFIG.audio.maxReconnectDelayMs ?? 15_000;
      const expDelay = Math.min(maxDelay, CONFIG.audio.reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1));
      const jitter = 0.75 + Math.random() * 0.5;
      const delay = Math.min(maxDelay, Math.round(expDelay * jitter));
      status = 'buffering';
      errorDetail = `Reconnecting (${reconnectAttempts}/${CONFIG.audio.maxReconnectAttempts})...`;
      emit();

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (sessionId !== playSessionId) return;
        if (currentStation && status !== 'paused' && status !== 'idle') {
          startStream(currentStation, { forceProxy: tryProxy, isRetry: true });
        }
      }, delay);
      return;
    }

    stopStatsTicker();
    if (reconnectAttempts > 0) reconnectFailCount += 1;
    deadAirCount += 1;
    pendingReconnectSuccess = false;
    status = 'dead-air';
    errorDetail = reason || 'Stream failed to respond.';
    emit();
  }

  async function startStream(station, { forceProxy = false, isRetry = false } = {}) {
    const sessionId = ++playSessionId;
    clearTimers();
    // Pause and clear any previous source BEFORE async hls.js import
    teardownMedia();

    if (!isRetry) {
      reconnectAttempts = 0;
      errorDetail = '';
      connectStartedAt = Date.now();
      ttfaMs = null;
      pendingReconnectSuccess = false;
      hlsNetworkRecovered = false;
      hlsMediaRecovered = false;
      hlsMediaErrorCount = 0;
    } else {
      pendingReconnectSuccess = true;
    }

    lastProgressAt = null;
    lastCurrentTime = 0;
    currentStation = station;
    status = 'connecting';
    emit();

    const streamUrl = resolvePlaybackUrl(station, forceProxy);
    const isHls = station.hls || /\.m3u8(\?|$)/i.test(station.url_resolved);

    armStallWatchdog(sessionId);

    try {
      if (isHls) {
        const preferNativeHls = isSafariOrIos() && audio.canPlayType('application/vnd.apple.mpegurl');
        if (preferNativeHls) {
          audio.src = streamUrl;
          await audio.play();
        } else {
          const { default: Hls } = await import('hls.js');
          if (sessionId !== playSessionId) return;
          if (Hls.isSupported()) {
            hlsInstance = new Hls({
              enableWorker: true,
              lowLatencyMode: false,
              backBufferLength: 30,
              liveSyncDurationCount: 3,
              liveMaxLatencyDurationCount: 8,
              maxBufferLength: 30,
              maxMaxBufferLength: 60,
              manifestLoadingTimeOut: 10000,
              manifestLoadingMaxRetry: 3,
              levelLoadingTimeOut: 10000,
              fragLoadingTimeOut: 15000,
              fragLoadingMaxRetry: 3,
              fragLoadingRetryDelay: 1000,
              nudgeMaxRetry: 5,
            });
            hlsInstance.loadSource(streamUrl);
            hlsInstance.attachMedia(audio);

            hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
              if (sessionId !== playSessionId) return;
              audio.play().catch((err) => {
                if (sessionId !== playSessionId || isInterruptedPlayError(err)) return;
                handleStreamFailure(err?.message || 'Unable to play HLS stream.', sessionId);
              });
            });

            hlsInstance.on(Hls.Events.FRAG_PARSING_METADATA, (_evt, data) => {
              if (sessionId !== playSessionId) return;
              for (const sample of data.samples || []) {
                const title = extractId3Text(sample.data);
                if (title && onHlsMetadata) onHlsMetadata(title);
              }
            });

            hlsInstance.on(Hls.Events.ERROR, (_evt, data) => {
              if (sessionId !== playSessionId) return;
              if (!data.fatal) {
                nonFatalHlsErrors += 1;
                return;
              }
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !hlsNetworkRecovered && hlsInstance) {
                hlsNetworkRecovered = true;
                try {
                  armStallWatchdog(sessionId);
                  hlsInstance.startLoad();
                  return;
                } catch {
                  // fall through to handleStreamFailure
                }
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsInstance) {
                hlsMediaErrorCount += 1;
                if (!hlsMediaRecovered) {
                  hlsMediaRecovered = true;
                  try {
                    armStallWatchdog(sessionId);
                    hlsInstance.recoverMediaError();
                    return;
                  } catch {
                    // fall through to handleStreamFailure
                  }
                } else if (hlsMediaErrorCount === 2) {
                  try {
                    armStallWatchdog(sessionId);
                    hlsInstance.swapAudioCodec();
                    hlsInstance.recoverMediaError();
                    return;
                  } catch {
                    // fall through to handleStreamFailure
                  }
                }
              }
              handleStreamFailure(`HLS error: ${data.details}`, sessionId);
            });
          } else if (audio.canPlayType('application/vnd.apple.mpegurl')) {
            audio.src = streamUrl;
            await audio.play();
          } else {
            throw new Error('HLS is not supported in this browser.');
          }
        }
      } else {
        audio.src = streamUrl;
        audio.load();
        await audio.play();
      }
    } catch (err) {
      if (sessionId !== playSessionId || isInterruptedPlayError(err)) return;
      if (err?.name === 'NotAllowedError') {
        clearTimers();
        status = 'paused';
        errorDetail = 'Autoplay blocked by browser — tap Play.';
        emit();
        return;
      }
      handleStreamFailure(err?.message || 'Unable to start audio stream.', sessionId);
    }
  }

  // Native audio lifecycle listeners
  audio.addEventListener('playing', () => {
    if (tearingDown || !currentStation || status === 'paused' || status === 'idle' || !audio.getAttribute('src')) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (connectStartedAt !== null) {
      ttfaMs = Math.max(0, Date.now() - connectStartedAt);
      connectStartedAt = null;
    }
    if (pendingReconnectSuccess) {
      reconnectSuccessCount += 1;
      pendingReconnectSuccess = false;
    }
    errorDetail = '';
    status = 'playing';
    startProgressWatchdog(playSessionId);
    startHealthyPlayTimer(playSessionId);
    startStatsTicker();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }
    emit();
  });

  audio.addEventListener('pause', () => {
    if (tearingDown) return;
    if (status === 'playing' || status === 'buffering' || status === 'connecting') {
      clearTimers();
      stopStatsTicker();
      pendingReconnectSuccess = false;
      status = currentStation ? 'paused' : 'idle';
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
      emit();
    }
  });

  audio.addEventListener('ended', () => {
    if (tearingDown || reconnectTimer) return;
    if (currentStation && status === 'playing') {
      handleStreamFailure('Stream ended unexpectedly.', playSessionId);
    }
  });

  audio.addEventListener('waiting', () => {
    if (tearingDown) return;
    if (status === 'playing') {
      rebufferCount += 1;
      status = 'buffering';
      stopHealthyPlayTimer();
      stopProgressWatchdog();
      armStallWatchdog(playSessionId);
      emit();
    } else if (status === 'connecting' && !stallTimer) {
      armStallWatchdog(playSessionId);
    }
  });

  audio.addEventListener('stalled', () => {
    if (tearingDown) return;
    if (status === 'playing') {
      rebufferCount += 1;
      status = 'buffering';
      stopHealthyPlayTimer();
      stopProgressWatchdog();
      armStallWatchdog(playSessionId);
      emit();
    }
  });

  audio.addEventListener('error', () => {
    // Ignore errors fired while tearing down, waiting for retry, idle/paused, or when src was cleared
    if (tearingDown || reconnectTimer) return;
    if (!audio.getAttribute('src') || status === 'paused' || status === 'idle') return;
    handleStreamFailure('Audio decode or network error.', playSessionId);
  });

  // Media Session API setup
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', () => {
        if (currentStation) startStream(currentStation);
      });
      navigator.mediaSession.setActionHandler('pause', () => pause());
      navigator.mediaSession.setActionHandler('stop', () => pause());
      navigator.mediaSession.setActionHandler('previoustrack', () => onPrevStation && onPrevStation());
      navigator.mediaSession.setActionHandler('nexttrack', () => onNextStation && onNextStation());
    } catch {
      // Some browsers restrict specific action handlers
    }
  }

  function pause() {
    playSessionId += 1;
    clearTimers();
    stopStatsTicker();
    stopSleepFade({ restoreVolume: true });
    cancelSquelchFade({ restoreVolume: true });
    pendingReconnectSuccess = false;
    lastProgressAt = null;
    lastCurrentTime = 0;
    status = currentStation ? 'paused' : 'idle';
    errorDetail = '';
    teardownMedia();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
    emit();
  }

  function checkAndRecover() {
    if (!currentStation) return false;
    if (reconnectTimer) return false;
    if (status === 'dead-air' || status === 'buffering' || status === 'connecting') {
      startStream(currentStation, { forceProxy: useProxy, isRetry: status !== 'dead-air' });
      return true;
    }
    if (status === 'playing') {
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (cur !== lastCurrentTime) {
        lastCurrentTime = cur;
        lastProgressAt = Date.now();
        return false;
      }
      if (lastProgressAt && Date.now() - lastProgressAt > 8_000) {
        handleStreamFailure('Stream stalled (recovery check).', playSessionId);
        return true;
      }
    }
    return false;
  }

  function togglePlay() {
    if (!currentStation) return;
    if (status === 'playing' || status === 'connecting' || status === 'buffering') {
      pause();
    } else {
      startStream(currentStation);
    }
  }

  function clearSquelchFade() {
    if (squelchFadeIntervalId) {
      clearInterval(squelchFadeIntervalId);
      squelchFadeIntervalId = null;
    }
  }

  function safeSetVolume(v) {
    try {
      audio.volume = Math.max(0, Math.min(1, v));
      return true;
    } catch {
      return false;
    }
  }

  function cancelSquelchFade({ restoreVolume = true } = {}) {
    clearSquelchFade();
    if (restoreVolume && savedPreSquelchVolume !== null) {
      safeSetVolume(savedPreSquelchVolume);
    }
    if (squelched) {
      audio.muted = false;
    }
    savedPreSquelchVolume = null;
    squelched = false;
  }

  function squelchFadeOut(durationMs = 1800) {
    clearSquelchFade();
    if (!squelched && savedPreSquelchVolume === null) {
      savedPreSquelchVolume = audio.volume;
    }
    squelched = true;

    const startVol = audio.volume;
    const dur = Math.max(0, Number(durationMs) || 0);
    if (dur === 0 || startVol <= 0) {
      safeSetVolume(0);
      audio.muted = true;
      emit();
      return;
    }

    const startTime = Date.now();
    let firstStep = true;
    squelchFadeIntervalId = setInterval(() => {
      const progress = Math.min(1, (Date.now() - startTime) / dur);
      if (progress >= 1) {
        clearSquelchFade();
        safeSetVolume(0);
        audio.muted = true;
        emit();
        return;
      }
      const factor = 0.5 * (1 + Math.cos(Math.PI * progress));
      const ok = safeSetVolume(startVol * factor);
      if (firstStep && !ok) {
        clearSquelchFade();
        audio.muted = true;
        emit();
        return;
      }
      firstStep = false;
    }, 50);
  }

  function squelchFadeIn(durationMs = 1200) {
    clearSquelchFade();
    const targetVol = savedPreSquelchVolume !== null ? savedPreSquelchVolume : audio.volume;
    audio.muted = false;
    squelched = false;

    if (!safeSetVolume(0)) {
      savedPreSquelchVolume = null;
      emit();
      return;
    }

    const dur = Math.max(0, Number(durationMs) || 0);
    if (dur === 0 || targetVol <= 0) {
      safeSetVolume(targetVol);
      savedPreSquelchVolume = null;
      emit();
      return;
    }

    const startTime = Date.now();
    squelchFadeIntervalId = setInterval(() => {
      const progress = Math.min(1, (Date.now() - startTime) / dur);
      if (progress >= 1) {
        clearSquelchFade();
        safeSetVolume(targetVol);
        savedPreSquelchVolume = null;
        emit();
        return;
      }
      const factor = 0.5 * (1 - Math.cos(Math.PI * progress));
      safeSetVolume(targetVol * factor);
    }, 50);
  }

  function setVolume(vol) {
    const raw = Number(vol);
    if (!Number.isFinite(raw)) return;
    cancelSquelchFade({ restoreVolume: false });
    const clamped = Math.max(0, Math.min(1, raw));
    safeSetVolume(clamped);
    if (sleepFading) {
      savedPreFadeVolume = clamped;
      fadeWindowMs = sleepEndsAt ? Math.max(500, sleepEndsAt - Date.now()) : SLEEP_FADE_MS;
    }
    if (clamped > 0 && audio.muted) audio.muted = false;
    writeStorage('signal_volume_v1', clamped);
    emit();
  }

  function toggleMute() {
    const nextMuted = !audio.muted;
    cancelSquelchFade({ restoreVolume: true });
    audio.muted = nextMuted;
    emit();
  }

  function stopSleepFade({ restoreVolume = false } = {}) {
    if (sleepFadeIntervalId) {
      clearInterval(sleepFadeIntervalId);
      sleepFadeIntervalId = null;
    }
    if (restoreVolume && savedPreFadeVolume !== null) {
      try {
        audio.volume = savedPreFadeVolume;
      } catch {
        // iOS Safari treats audio.volume as read-only
      }
    }
    sleepFading = false;
    savedPreFadeVolume = null;
    fadeWindowMs = SLEEP_FADE_MS;
  }

  function finishSleepTimer() {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    sleepEndsAt = null;
    sleepMinutes = null;
    pause();
  }

  function startSleepFade() {
    if (sleepFading || !sleepEndsAt) return;
    sleepFading = true;
    savedPreFadeVolume = audio.volume;
    fadeWindowMs = Math.max(500, Math.min(SLEEP_FADE_MS, sleepEndsAt - Date.now()));
    emit();

    sleepFadeIntervalId = setInterval(() => {
      if (!sleepEndsAt) {
        stopSleepFade({ restoreVolume: true });
        return;
      }
      const remaining = sleepEndsAt - Date.now();
      if (remaining <= 0) {
        finishSleepTimer();
        return;
      }
      if (audio.paused) return;
      const ratio = Math.max(0, Math.min(1, remaining / fadeWindowMs));
      const baseVol = savedPreFadeVolume !== null ? savedPreFadeVolume : audio.volume;
      try {
        audio.volume = baseVol * ratio;
      } catch {
        // Ignore read-only volume errors on iOS Safari
      }
    }, 500);
  }

  function scheduleSleepTimer() {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    if (!sleepEndsAt) return;
    const remaining = sleepEndsAt - Date.now();
    if (remaining <= 0) {
      finishSleepTimer();
      return;
    }
    if (remaining <= SLEEP_FADE_MS) {
      startSleepFade();
      sleepTimerId = setTimeout(finishSleepTimer, remaining);
    } else {
      sleepTimerId = setTimeout(() => {
        sleepTimerId = null;
        scheduleSleepTimer();
      }, remaining - SLEEP_FADE_MS);
    }
  }

  function setSleepTimer(minutes) {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    stopSleepFade({ restoreVolume: true });
    if (!minutes || minutes <= 0) {
      sleepEndsAt = null;
      sleepMinutes = null;
      emit();
      return;
    }
    sleepMinutes = minutes;
    sleepEndsAt = Date.now() + minutes * 60_000;
    scheduleSleepTimer();
    emit();
  }

  function extendSleepTimer(addMinutes = 15) {
    const mins = Number(addMinutes) > 0 ? Number(addMinutes) : 15;
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    stopSleepFade({ restoreVolume: true });
    sleepEndsAt = Math.max(Date.now(), sleepEndsAt || Date.now()) + mins * 60_000;
    sleepMinutes = Math.max(1, Math.round((sleepEndsAt - Date.now()) / 60_000));
    scheduleSleepTimer();
    emit();
  }

  function checkSleepTimer() {
    if (sleepEndsAt && Date.now() >= sleepEndsAt) {
      finishSleepTimer();
      return true;
    }
    if (sleepEndsAt && !sleepFading && sleepEndsAt - Date.now() <= SLEEP_FADE_MS) {
      scheduleSleepTimer();
    }
    return false;
  }

  function updateMediaSession({ title, artist, album, artworkUrl }) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const artwork = artworkUrl
      ? [{ src: artworkUrl, sizes: '600x600', type: inferArtworkMime(artworkUrl) }]
      : [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }];

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || currentStation?.name || 'SQUELCH',
        artist: artist || 'Live radio',
        album: album || currentStation?.name || 'SQUELCH',
        artwork,
      });
    } catch {
      // ignore
    }
  }

  return {
    play(station) {
      return startStream(station);
    },
    pause,
    togglePlay,
    retry() {
      if (currentStation) startStream(currentStation);
    },
    checkAndRecover,
    setVolume,
    toggleMute,
    squelchFadeOut,
    squelchFadeIn,
    cancelSquelchFade,
    setSleepTimer,
    extendSleepTimer,
    checkSleepTimer,
    syncStats: flushListeningMinutes,
    updateMediaSession,
    getState() {
      return {
        status,
        errorDetail,
        station: currentStation,
        volume: audio.volume,
        muted: audio.muted,
        usingProxy: useProxy,
        reconnectAttempts,
        health: getHealthSnapshot(),
        sleepEndsAt,
        sleepMinutes,
        sleepFading,
      };
    },
  };
}
