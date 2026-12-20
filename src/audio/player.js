/**
 * Stable Radio Audio Engine (HTML5 Audio + lazy-loaded hls.js).
 * - Automatic http:// -> Worker /api/stream mixed-content proxy on HTTPS sites
 * - Monotonic playSessionId to ignore AbortError / stale load races on rapid station switching
 * - Buffering/stall watchdog with exponential backoff reconnect
 * - HLS ID3 timed metadata extraction (TIT2 / TPE1)
 * - Media Session API integration (lock-screen & notification controls)
 * - Sleep timer, wake-to-station alarm, and daily listening stats
 */

import { CONFIG } from '../config.js';
import { readStorage, writeStorage } from '../utils/storage.js';

/**
 * Lightweight ID3v2 text frame parser for HLS timed metadata (FRAG_PARSING_METADATA).
 */
function extractId3Text(data) {
  if (!(data instanceof Uint8Array) || data.length < 10) return '';
  if (data[0] !== 0x49 || data[1] !== 0x44 || data[2] !== 0x33) return '';

  const frames = {};
  let offset = 10;
  const decoder = new TextDecoder('utf-8', { fatal: false });

  while (offset + 10 < data.length) {
    const id = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;

    const size =
      (data[offset + 4] << 24) |
      (data[offset + 5] << 16) |
      (data[offset + 6] << 8) |
      data[offset + 7];

    offset += 10;
    if (size <= 0 || offset + size > data.length) break;

    if (id === 'TIT2' || id === 'TPE1' || id === 'TXXX') {
      const payload = data.subarray(offset + 1, offset + size);
      const text = decoder.decode(payload).replace(/\u0000/g, '').trim();
      if (text) frames[id] = text;
    }
    offset += size;
  }

  if (frames.TPE1 && frames.TIT2) return `${frames.TPE1} - ${frames.TIT2}`;
  return frames.TIT2 || frames.TXXX || '';
}

function isInterruptedPlayError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  const msg = String(err.message || '');
  return /interrupted by a new load|interrupted by a call to pause/i.test(msg);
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
  let useProxy = false;
  let playSessionId = 0;

  // Volume persistence
  const savedVol = readStorage('signal_volume_v1', 0.85);
  audio.volume = typeof savedVol === 'number' ? Math.max(0, Math.min(1, savedVol)) : 0.85;

  // Sleep timer state
  let sleepEndsAt = null;
  let sleepMinutes = null;
  let sleepTimerId = null;

  // Listening stats ticker (records minutes played per YYYY-MM-DD)
  let statsIntervalId = null;

  function emit() {
    onStateChange({
      status,
      errorDetail,
      station: currentStation,
      volume: audio.volume,
      muted: audio.muted,
      usingProxy: useProxy,
      reconnectAttempts,
      sleepEndsAt,
      sleepMinutes,
    });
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

  function recordListeningMinute() {
    if (status !== 'playing' || !currentStation) return;
    const today = new Date().toISOString().slice(0, 10);
    const stats = readStorage('signal_stats_v1', {});
    stats[today] = (stats[today] || 0) + 1;
    const keys = Object.keys(stats).sort();
    if (keys.length > 60) {
      keys.slice(0, keys.length - 60).forEach((k) => delete stats[k]);
    }
    writeStorage('signal_stats_v1', stats);
  }

  function startStatsTicker() {
    if (statsIntervalId) return;
    statsIntervalId = setInterval(recordListeningMinute, 60_000);
  }

  function stopStatsTicker() {
    if (statsIntervalId) {
      clearInterval(statsIntervalId);
      statsIntervalId = null;
    }
  }

  function resolvePlaybackUrl(station, forceProxy) {
    const raw = station.url_resolved;
    const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
    const isHttpStream = raw.startsWith('http://');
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
      if (sessionId !== playSessionId) return;
      if (status === 'connecting' || status === 'buffering') {
        handleStreamFailure('Stream stalled while buffering.', sessionId);
      }
    }, CONFIG.audio.stallTimeoutMs);
  }

  function handleStreamFailure(reason, sessionId = playSessionId) {
    if (sessionId !== playSessionId) return;
    if (!currentStation || status === 'paused' || status === 'idle') return;
    clearTimers();

    if (reconnectAttempts < CONFIG.audio.maxReconnectAttempts) {
      reconnectAttempts += 1;
      const tryProxy = useProxy || reconnectAttempts >= 2;
      const delay = CONFIG.audio.reconnectBaseDelayMs * 2 ** (reconnectAttempts - 1);
      status = 'buffering';
      errorDetail = `Reconnecting (${reconnectAttempts}/${CONFIG.audio.maxReconnectAttempts})...`;
      emit();

      reconnectTimer = setTimeout(() => {
        if (sessionId !== playSessionId) return;
        if (currentStation && status !== 'paused' && status !== 'idle') {
          startStream(currentStation, { forceProxy: tryProxy, isRetry: true });
        }
      }, delay);
      return;
    }

    destroyHls();
    stopStatsTicker();
    status = 'dead-air';
    errorDetail = reason || 'Stream failed to respond.';
    emit();
  }

  async function startStream(station, { forceProxy = false, isRetry = false } = {}) {
    const sessionId = ++playSessionId;
    clearTimers();
    destroyHls();

    if (!isRetry) {
      reconnectAttempts = 0;
      errorDetail = '';
    }

    currentStation = station;
    status = 'connecting';
    emit();

    const streamUrl = resolvePlaybackUrl(station, forceProxy);
    const isHls = station.hls || /\.m3u8(\?|$)/i.test(station.url_resolved);

    armStallWatchdog(sessionId);

    try {
      if (isHls) {
        if (audio.canPlayType('application/vnd.apple.mpegurl')) {
          audio.src = streamUrl;
          await audio.play();
        } else {
          const { default: Hls } = await import('hls.js');
          if (sessionId !== playSessionId) return;
          if (!Hls.isSupported()) {
            throw new Error('HLS is not supported in this browser.');
          }
          hlsInstance = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            backBufferLength: 30,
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
            if (data.fatal) {
              handleStreamFailure(`HLS error: ${data.details}`, sessionId);
            }
          });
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
    clearTimers();
    reconnectAttempts = 0;
    errorDetail = '';
    status = 'playing';
    startStatsTicker();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }
    emit();
  });

  audio.addEventListener('waiting', () => {
    if (status === 'playing' || status === 'connecting') {
      status = 'buffering';
      armStallWatchdog(playSessionId);
      emit();
    }
  });

  audio.addEventListener('stalled', () => {
    if (status === 'playing') {
      status = 'buffering';
      armStallWatchdog(playSessionId);
      emit();
    }
  });

  audio.addEventListener('error', () => {
    // Ignore errors fired while idle/paused or when src was intentionally cleared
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
    destroyHls();
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    stopStatsTicker();
    status = currentStation ? 'paused' : 'idle';
    errorDetail = '';
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
    emit();
  }

  function togglePlay() {
    if (!currentStation) return;
    if (status === 'playing' || status === 'connecting' || status === 'buffering') {
      pause();
    } else {
      startStream(currentStation);
    }
  }

  function setVolume(vol) {
    const clamped = Math.max(0, Math.min(1, Number(vol)));
    audio.volume = clamped;
    if (clamped > 0 && audio.muted) audio.muted = false;
    writeStorage('signal_volume_v1', clamped);
    emit();
  }

  function toggleMute() {
    audio.muted = !audio.muted;
    emit();
  }

  function setSleepTimer(minutes) {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    if (!minutes || minutes <= 0) {
      sleepEndsAt = null;
      sleepMinutes = null;
      emit();
      return;
    }
    sleepMinutes = minutes;
    sleepEndsAt = Date.now() + minutes * 60_000;
    sleepTimerId = setTimeout(() => {
      sleepEndsAt = null;
      sleepMinutes = null;
      sleepTimerId = null;
      pause();
    }, minutes * 60_000);
    emit();
  }

  function updateMediaSession({ title, artist, album, artworkUrl }) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const artwork = artworkUrl
      ? [{ src: artworkUrl, sizes: '600x600', type: 'image/jpeg' }]
      : [{ src: '/icons/icon-512.svg', sizes: '512x512', type: 'image/svg+xml' }];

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
    setVolume,
    toggleMute,
    setSleepTimer,
    updateMediaSession,
    getState() {
      return {
        status,
        errorDetail,
        station: currentStation,
        volume: audio.volume,
        muted: audio.muted,
        usingProxy: useProxy,
        sleepEndsAt,
        sleepMinutes,
      };
    },
  };
}
