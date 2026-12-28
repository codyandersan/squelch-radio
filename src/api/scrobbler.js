/**
 * Client-side ListenBrainz (MusicBrainz) scrobbler controller:
 * - Tracks accumulated playback duration for eligible songs (pauses/buffers don't count).
 * - Debounces `playing_now` (2.5s settle delay unless artwork already verified)
 *   so AI Pass 3 can reject false positives before hitting ListenBrainz.
 * - Scrobbles at 45s of playback (or >= 30s on early track/stream change),
 *   with a 120s anti-flicker cooldown against duplicate scrobbles.
 * - Persists offline/failed scrobbles in localStorage (max 50 items).
 */

import { readStorage, writeStorage } from '../utils/storage.js';
import { looksLikeUnhandledMetadata, normalizeForCompare } from '../utils/textClean.js';

const QUEUE_KEY = 'signal_listenbrainz_queue_v1';
const MAX_QUEUE_ITEMS = 50;
const MIN_SCROBBLE_MS = 30_000;
const SCROBBLE_TIMER_MS = 45_000;
const NOW_PLAYING_SETTLE_MS = 2500;
const FLICKER_COOLDOWN_MS = 120_000;

export function isEligibleSong(meta) {
  if (!meta || meta.kind !== 'song' || meta.isGarbage) return false;
  if (!Boolean(meta.artist?.trim()) || !Boolean(meta.title?.trim())) return false;
  if (looksLikeUnhandledMetadata(meta.title) || looksLikeUnhandledMetadata(meta.artist)) return false;
  return true;
}

export function createScrobbleController({ getWorkerUrl, getAuth, onSessionInvalid, onScrobbled } = {}) {
  let activeTrack = null;
  let scrobbleTimer = null;
  let nowPlayingTimer = null;
  let lastScrobbled = null;
  let isFlushing = false;

  function loadQueue() {
    const raw = readStorage(QUEUE_KEY, []);
    return Array.isArray(raw) ? raw : [];
  }

  function saveQueue(items) {
    const trimmed = items.length > MAX_QUEUE_ITEMS ? items.slice(-MAX_QUEUE_ITEMS) : items;
    writeStorage(QUEUE_KEY, trimmed);
  }

  function clearTimers() {
    if (scrobbleTimer) {
      clearTimeout(scrobbleTimer);
      scrobbleTimer = null;
    }
    if (nowPlayingTimer) {
      clearTimeout(nowPlayingTimer);
      nowPlayingTimer = null;
    }
  }

  function flushAccumulated() {
    if (activeTrack && activeTrack.lastResumedAt != null) {
      activeTrack.accumulatedMs += Math.max(0, Date.now() - activeTrack.lastResumedAt);
      activeTrack.lastResumedAt = null;
    }
  }

  function getWorkerBase() {
    return String(getWorkerUrl?.() || '').trim().replace(/\/+$/, '');
  }

  function buildTrackMetadata(track) {
    const durationSec = track.durationSec || track.duration || 0;
    return {
      artist_name: track.artist,
      track_name: track.title,
      ...(track.album ? { release_name: track.album } : {}),
      additional_info: {
        media_player: 'SQUELCH',
        submission_client: 'SQUELCH',
        submission_client_version: '1.0',
        ...(durationSec > 0 ? { duration: durationSec } : {}),
      },
    };
  }

  async function sendNowPlaying(track) {
    const auth = getAuth?.();
    if (!auth?.token || !auth?.enabled) return;
    const workerBase = getWorkerBase();
    if (!workerBase) return;

    track.nowPlayingSent = true;
    try {
      const res = await fetch(`${workerBase}/api/listenbrainz/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: auth.token,
          listenType: 'playing_now',
          payload: [{ track_metadata: buildTrackMetadata(track) }],
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 401 || data?.invalidToken) {
        onSessionInvalid?.();
      }
    } catch {
      // Non-critical ephemeral call; ignore transient network errors
    }
  }

  function scheduleNowPlaying(delayMs) {
    if (!activeTrack || activeTrack.nowPlayingSent) return;
    if (nowPlayingTimer) {
      clearTimeout(nowPlayingTimer);
      nowPlayingTimer = null;
    }
    if (delayMs <= 0) {
      sendNowPlaying(activeTrack);
      return;
    }
    nowPlayingTimer = setTimeout(() => {
      nowPlayingTimer = null;
      if (activeTrack && !activeTrack.nowPlayingSent) {
        sendNowPlaying(activeTrack);
      }
    }, delayMs);
  }

  function scheduleScrobbleTimer() {
    if (scrobbleTimer) {
      clearTimeout(scrobbleTimer);
      scrobbleTimer = null;
    }
    if (!activeTrack || activeTrack.scrobbled) return;
    const remaining = Math.max(0, SCROBBLE_TIMER_MS - activeTrack.accumulatedMs);
    scrobbleTimer = setTimeout(() => {
      scrobbleTimer = null;
      if (!activeTrack || activeTrack.scrobbled) return;
      flushAccumulated();
      if (activeTrack.accumulatedMs >= MIN_SCROBBLE_MS) {
        enqueueScrobble(activeTrack);
      } else {
        activeTrack.lastResumedAt = Date.now();
        scheduleScrobbleTimer();
      }
    }, remaining);
  }

  function enqueueScrobble(track) {
    if (!track || track.scrobbled) return;
    track.scrobbled = true;
    lastScrobbled = { normKey: track.normKey, ts: Date.now() };

    const item = {
      artist: track.artist,
      title: track.title,
      album: track.album || '',
      duration: track.durationSec || 0,
      timestamp: Math.floor(track.startTs / 1000),
    };

    const queue = loadQueue();
    queue.push(item);
    saveQueue(queue);
    flushQueue();
  }

  function finalizeActiveTrack() {
    clearTimers();
    if (!activeTrack) return;
    flushAccumulated();
    if (activeTrack.accumulatedMs >= MIN_SCROBBLE_MS && !activeTrack.scrobbled) {
      enqueueScrobble(activeTrack);
    }
    activeTrack = null;
  }

  async function flushQueue() {
    if (isFlushing) return false;
    const auth = getAuth?.();
    if (!auth?.token || !auth?.enabled) return false;

    const batch = loadQueue();
    if (batch.length === 0) return true;

    const workerBase = getWorkerBase();
    if (!workerBase) return false;

    isFlushing = true;
    let shouldReflush = false;
    try {
      const bodyStr = JSON.stringify({
        token: auth.token,
        listenType: batch.length === 1 ? 'single' : 'import',
        payload: batch.map((t) => ({
          listened_at: t.timestamp,
          track_metadata: buildTrackMetadata(t),
        })),
      });
      const res = await fetch(`${workerBase}/api/listenbrainz/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        ...(bodyStr.length < 32_768 ? { keepalive: true } : {}),
      });
      const data = await res.json().catch(() => null);

      if (res.status === 401 || data?.invalidToken) {
        onSessionInvalid?.();
        return false;
      }

      if (res.status === 400) {
        // Permanent malformed-payload rejection: drop this batch so it cannot wedge future scrobbles
        const rejectedKeys = new Set(
          batch.map((t) => `${t.timestamp}::${t.artist}::${t.title}`),
        );
        const current = loadQueue();
        const remaining = current.filter(
          (t) => !rejectedKeys.has(`${t.timestamp}::${t.artist}::${t.title}`),
        );
        saveQueue(remaining);
        shouldReflush = remaining.length > 0;
        return false;
      }

      if (!res.ok || data?.ok === false) {
        return false;
      }

      // Remove only the flushed batch items in case new items arrived while in flight
      const flushedKeys = new Set(
        batch.map((t) => `${t.timestamp}::${t.artist}::${t.title}`),
      );
      const current = loadQueue();
      const remaining = current.filter(
        (t) => !flushedKeys.has(`${t.timestamp}::${t.artist}::${t.title}`),
      );
      saveQueue(remaining);
      shouldReflush = remaining.length > 0;

      const lastTrack = batch[batch.length - 1];
      onScrobbled?.(lastTrack, batch.length);
      return true;
    } catch {
      return false;
    } finally {
      isFlushing = false;
      if (shouldReflush) {
        flushQueue();
      }
    }
  }

  function onMetadata(meta, playerStatus) {
    const auth = getAuth?.();
    if (!auth?.token || !auth?.enabled) {
      clearTimers();
      activeTrack = null;
      return;
    }

    if (!isEligibleSong(meta)) {
      finalizeActiveTrack();
      return;
    }

    const artist = meta.artist.trim();
    const title = meta.title.trim();
    const normKey = `${meta.stationuuid || ''}::${normalizeForCompare(artist)}::${normalizeForCompare(title)}`;

    if (activeTrack && activeTrack.normKey === normKey) {
      if (meta.album && !activeTrack.album) activeTrack.album = meta.album;
      if (meta.durationSec && !activeTrack.durationSec) activeTrack.durationSec = meta.durationSec;
      if (meta.artworkStatus === 'found') activeTrack.artworkFound = true;

      if (playerStatus === 'playing') {
        if (activeTrack.lastResumedAt == null) {
          activeTrack.lastResumedAt = Date.now();
        }
        if (!activeTrack.nowPlayingSent) {
          if (meta.artworkStatus === 'found') {
            scheduleNowPlaying(0);
          } else if (!nowPlayingTimer) {
            scheduleNowPlaying(NOW_PLAYING_SETTLE_MS);
          }
        }
        if (!activeTrack.scrobbled && !scrobbleTimer) {
          scheduleScrobbleTimer();
        }
      }
      return;
    }

    // Track changed
    finalizeActiveTrack();

    if (
      lastScrobbled &&
      lastScrobbled.normKey === normKey &&
      Date.now() - lastScrobbled.ts < FLICKER_COOLDOWN_MS
    ) {
      return;
    }

    const isPlaying = playerStatus === 'playing';
    const artworkFound = meta.artworkStatus === 'found';
    activeTrack = {
      stationuuid: meta.stationuuid || '',
      artist,
      title,
      album: meta.album || '',
      durationSec: meta.durationSec || 0,
      normKey,
      startTs: Date.now(),
      accumulatedMs: 0,
      lastResumedAt: isPlaying ? Date.now() : null,
      nowPlayingSent: false,
      scrobbled: false,
      artworkFound,
    };

    if (isPlaying) {
      scheduleNowPlaying(artworkFound ? 0 : NOW_PLAYING_SETTLE_MS);
      scheduleScrobbleTimer();
    }
  }

  function onPlayerState(status) {
    if (!activeTrack) return;

    if (status === 'playing') {
      if (activeTrack.lastResumedAt == null) {
        activeTrack.lastResumedAt = Date.now();
      }
      if (!activeTrack.nowPlayingSent && !nowPlayingTimer) {
        scheduleNowPlaying(activeTrack.artworkFound ? 0 : NOW_PLAYING_SETTLE_MS);
      }
      if (!activeTrack.scrobbled && !scrobbleTimer) {
        scheduleScrobbleTimer();
      }
    } else if (status === 'paused' || status === 'buffering' || status === 'connecting') {
      flushAccumulated();
      clearTimers();
    } else if (status === 'dead-air' || status === 'idle') {
      finalizeActiveTrack();
    }
  }

  function stop({ finalize = true } = {}) {
    if (finalize) {
      finalizeActiveTrack();
    } else {
      clearTimers();
      activeTrack = null;
    }
  }

  function getQueueLength() {
    return loadQueue().length;
  }

  return {
    onMetadata,
    onPlayerState,
    flushQueue,
    stop,
    getQueueLength,
  };
}
