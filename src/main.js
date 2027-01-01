/**
 * SQUELCH — Main Application Controller (Production)
 */

import './styles/main.css';
import { CONFIG } from './config.js';
import { readStorage, writeStorage } from './utils/storage.js';
import { formatDisplayStationName, looksLikeUnhandledMetadata } from './utils/textClean.js';
import { recordDiagEvent, exportDiagSnapshot, clearDiagEvents } from './utils/diagnostics.js';
import {
  searchStations,
  getStationByUuid,
  findStationsNear,
  pingStationClick,
  getDirectoryFacets,
} from './api/radioBrowser.js';
import { createNowPlayingController } from './api/nowPlaying.js';
import { buildLyricsCacheKey, fetchTrackLyrics } from './api/lyrics.js';
import { createScrobbleController } from './api/scrobbler.js';
import { resolveStationThumbnail } from './api/artwork.js';
import { fetchAiStatus, clearAiCache } from './api/aiClassifier.js';
import {
  fetchTrackDeepLinks,
  fetchVibeMatch,
  createLivePreviewProber,
} from './api/edgeFeatures.js';
import { parseCustomStreamUrl, parsePlaylistText, exportStationsToM3u } from './utils/playlist.js';
import { createAudioPlayer } from './audio/player.js';
import { sampleInkFromImageUrl, applyAccentInk, pickCuratedInk } from './ui/colorSampler.js';
import {
  renderNowPlayingPoster,
  renderListenModal,
  renderSquelchHelpModal,
  renderOverrideModal,
  exportShareCardPng,
} from './ui/nowPlayingView.js';
import { exportCollectorPosterPng } from './ui/posterStudio.js';
import { computeWeeklyReceipt, exportPressingReceiptPng } from './ui/pressingReceipt.js';
import { renderBrowseView } from './ui/browseView.js';
import { renderLibraryView, renderHistoryView, renderSettingsView } from './ui/drawers.js';
import { ICONS } from './ui/icons.js';

const appEl = document.getElementById('app');

// Global broken/1x1 image swap helpers -> replace with crisp native Anton monogram
window.__signalSwapThumbMonogram = (img) => {
  if (!img || !img.parentElement) return;
  const span = document.createElement('span');
  span.className = 'thumb-monogram';
  span.setAttribute('aria-hidden', 'true');
  span.textContent = img.dataset.monogram || 'FM';
  img.replaceWith(span);
};

window.__signalSwapPosterMonogram = (img) => {
  if (!img || !img.parentElement) return;
  const wrap = document.createElement('div');
  wrap.className = 'poster-monogram';
  wrap.setAttribute('aria-hidden', 'true');
  const span = document.createElement('span');
  span.textContent = img.dataset.monogram || 'FM';
  wrap.appendChild(span);
  img.replaceWith(wrap);
};

let lastAutoHopAt = 0;
let squelchMutedAt = 0;
let vibeRequestToken = 0;

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const storedOverrides = readStorage('signal_overrides_v1', {});
const initialOverrides =
  storedOverrides && typeof storedOverrides === 'object' && !Array.isArray(storedOverrides)
    ? storedOverrides
    : {};

const RADIO_BROWSER_UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;

// Central reactive state
const state = {
  theme: readStorage('signal_theme_v1', 'light'),
  dataSaver: readStorage('signal_data_saver_v1', false),
  workerUrl: CONFIG.workerBaseUrl,
  aiEnabled: readStorage('signal_ai_enabled_v1', true),
  aiProvider: readStorage('signal_ai_provider_v1', 'auto'), // 'auto' | 'cloudflare' | 'gemini'
  aiStatus: null,
  squelchMode: readStorage('signal_squelch_mode_v1', 'off'), // 'off' | 'mute' | 'hop'
  squelchMutedByApp: false,
  vibeMode: false,
  vibeNote: '',
  vibeLoading: false,
  accentHex: CONFIG.palette.defaultInk,
  offline: !navigator.onLine,

  activeTab: 'browse', // 'browse' | 'library' | 'history' | 'settings'
  mobilePanel: 'poster', // 'poster' | 'panel'
  browseMode: 'list', // 'list' | 'dial'
  dialIndex: 0,
  listenModal: null, // { query, label } | null
  squelchHelpOpen: false,
  overrideModalOpen: false,
  editingSaved: false,
  libraryToolsOpen: false,
  toolsDiagOpen: false,
  listenbrainz: readStorage('signal_listenbrainz_v1', {
    token: '',
    username: '',
    enabled: true,
    scrobbleCount: 0,
    lastScrobbled: '',
  }),
  listenbrainzQueueCount: 0,

  stations: readStorage('signal_last_stations_v1', []),
  loadingStations: true,
  stationsError: '',
  facets: { countries: [], languages: [], tags: [], codecs: [] },
  filters: {
    name: '',
    countrycode: '',
    language: '',
    tag: '',
    codec: '',
    bitrateMin: '',
    preset: 'trending',
    open: false,
  },

  favourites: readStorage('signal_favs_v1', []),
  recent: readStorage('signal_recent_v1', []),
  songHistory: readStorage('signal_song_history_v1', []),
  knownTracks: {},
  stationOverrides: initialOverrides,
  stats: readStorage('signal_stats_v1', {}),

  player: {
    status: 'idle',
    errorDetail: '',
    station: null,
    volume: 0.85,
    muted: false,
    usingProxy: false,
    sleepEndsAt: null,
    sleepMinutes: null,
  },
  nowPlaying: null,
  lyrics: {
    open: false,
    key: '',
    status: 'idle',
    text: '',
    source: '',
    instrumental: false,
  },
  stationThumb: '',
  toast: '',
};

let searchAbort = null;
let lyricsAbort = null;

function resetLyricsState({ close = false } = {}) {
  if (lyricsAbort) {
    lyricsAbort.abort();
    lyricsAbort = null;
  }
  state.lyrics = {
    open: close ? false : state.lyrics.open,
    key: '',
    status: 'idle',
    text: '',
    source: '',
    instrumental: false,
  };
}

async function loadLyricsForCurrentTrack({ bypassCache = false } = {}) {
  const np = state.nowPlaying;
  if (!np || np.kind !== 'song' || !np.title) {
    resetLyricsState({ close: true });
    render();
    return;
  }

  const key = buildLyricsCacheKey(np.artist, np.title);
  if (!bypassCache && state.lyrics.key === key && ['ready', 'instrumental', 'not-found'].includes(state.lyrics.status)) {
    state.lyrics.open = true;
    render();
    return;
  }

  if (lyricsAbort) lyricsAbort.abort();
  lyricsAbort = new AbortController();
  const signal = lyricsAbort.signal;

  state.lyrics = {
    open: true,
    key,
    status: 'loading',
    text: '',
    source: '',
    instrumental: false,
  };
  render();

  const res = await fetchTrackLyrics(
    {
      artist: np.artist || '',
      title: np.title || '',
      album: np.album || '',
      durationSec: np.durationSec || 0,
      appleTrackId: np.appleTrackId || '',
    },
    { signal, bypassCache },
  );

  if (signal.aborted || res?.aborted) return;
  const curNp = state.nowPlaying;
  if (!curNp || curNp.kind !== 'song' || buildLyricsCacheKey(curNp.artist, curNp.title) !== key) {
    return;
  }

  if (res?.found) {
    state.lyrics = {
      open: state.lyrics.open,
      key,
      status: res.instrumental ? 'instrumental' : 'ready',
      text: res.lyrics || '',
      source: res.source || '',
      instrumental: Boolean(res.instrumental),
    };
  } else if (res?.ok) {
    state.lyrics = {
      open: state.lyrics.open,
      key,
      status: 'not-found',
      text: '',
      source: '',
      instrumental: false,
    };
  } else {
    state.lyrics = {
      open: state.lyrics.open,
      key,
      status: 'error',
      text: '',
      source: '',
      instrumental: false,
    };
  }
  render();
}
let toastTimer = null;
let suppressNextRender = false;
let retintSeq = 0;
let lastModalTrigger = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function syncBrowserHistory({ push = false, stationUuid = null } = {}) {
  try {
    const u = new URL(window.location.href);
    if (stationUuid) {
      u.searchParams.set('station', stationUuid);
    }
    const navState = {
      signalNav: true,
      mobilePanel: state.mobilePanel,
      activeTab: state.activeTab,
    };
    if (push) {
      window.history.pushState(navState, '', u.toString());
    } else {
      window.history.replaceState(navState, '', u.toString());
    }
  } catch {
    // ignore
  }
}

function showToast(msg) {
  state.toast = msg;
  renderToast();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = '';
    renderToast();
  }, 2600);
}

function renderToast() {
  const el = document.getElementById('signal-toast');
  if (!el) return;
  const textEl = el.querySelector('.toast-text');
  if (textEl) textEl.textContent = state.toast;
  el.classList.toggle('is-visible', Boolean(state.toast));
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', state.theme === 'dark' ? '#141414' : '#f5f5f5');
}

function isFavourite(stationuuid) {
  return Boolean(stationuuid && state.favourites.some((f) => f.stationuuid === stationuuid));
}

function findStationByUuidLocal(uuid) {
  return (
    state.stations.find((s) => s.stationuuid === uuid) ||
    state.favourites.find((s) => s.stationuuid === uuid) ||
    state.recent.find((s) => s.stationuuid === uuid) ||
    null
  );
}

function pushRecent(station) {
  state.recent = [station, ...state.recent.filter((s) => s.stationuuid !== station.stationuuid)].slice(0, 25);
  writeStorage('signal_recent_v1', state.recent);
}

async function retintFromVisual(imageUrl, seed) {
  const seq = ++retintSeq;
  const hex = state.dataSaver
    ? pickCuratedInk(seed)
    : await sampleInkFromImageUrl(imageUrl, seed);
  if (seq !== retintSeq) return;
  state.accentHex = hex;
  applyAccentInk(hex);
}

async function refreshAiStatus() {
  state.aiStatus = await fetchAiStatus(state.workerUrl);
  if (state.activeTab === 'settings') render();
}

function updateStationTrackInPlace(uuid, label) {
  if (!uuid || !label) return;
  const buttons = appEl.querySelectorAll('.station-row-btn[data-action="play-station"]');
  for (const btn of buttons) {
    if (btn.dataset.uuid !== uuid) continue;
    const info = btn.querySelector('.station-info');
    if (!info) continue;
    let trackEl = info.querySelector('.station-track');
    if (trackEl) {
      trackEl.textContent = label;
    } else {
      const metaEl = info.querySelector('.station-meta');
      trackEl = document.createElement('span');
      trackEl.className = 'station-track';
      trackEl.textContent = label;
      if (metaEl) metaEl.replaceWith(trackEl);
      else info.appendChild(trackEl);
    }
  }
}

const scrobbler = createScrobbleController({
  getWorkerUrl: () => state.workerUrl,
  getAuth: () => state.listenbrainz,
  onSessionInvalid: () => {
    state.listenbrainz = {
      token: '',
      username: '',
      enabled: false,
      scrobbleCount: state.listenbrainz?.scrobbleCount || 0,
      lastScrobbled: '',
    };
    writeStorage('signal_listenbrainz_v1', state.listenbrainz);
    scrobbler.stop({ finalize: false });
    showToast('ListenBrainz token rejected — reconnect in Tools.');
    if (!document.hidden && state.activeTab === 'settings') render();
  },
  onScrobbled: (track, count = 1) => {
    state.listenbrainz = {
      ...state.listenbrainz,
      scrobbleCount: (state.listenbrainz?.scrobbleCount || 0) + count,
      lastScrobbled: track ? `${track.artist} — ${track.title}` : state.listenbrainz?.lastScrobbled || '',
    };
    state.listenbrainzQueueCount = scrobbler.getQueueLength();
    writeStorage('signal_listenbrainz_v1', state.listenbrainz);
    if (!document.hidden && state.activeTab === 'settings') render();
  },
});
state.listenbrainzQueueCount = scrobbler.getQueueLength();

const livePreviewProber = createLivePreviewProber({
  getWorkerUrl: () => state.workerUrl,
  isDataSaver: () => state.dataSaver,
  getStationOverride: (uuid) => state.stationOverrides[uuid] || 'auto',
  onTrack: (uuid, info) => {
    const label = typeof info === 'string' ? info : info?.label || '';
    if (!label) return;
    state.knownTracks[uuid] = label;
    if (!document.hidden && state.activeTab === 'browse') {
      updateStationTrackInPlace(uuid, label);
    }
  },
});

// Now-Playing metadata controller
const nowPlayingCtrl = createNowPlayingController({
  getWorkerUrl: () => state.workerUrl,
  isDataSaver: () => state.dataSaver,
  getStationOverride: (uuid) => (uuid && state.stationOverrides[uuid]) || 'auto',
  getAiConfig: () => ({ enabled: state.aiEnabled, provider: state.aiProvider }),
  onUpdate: async (meta) => {
    const prevNp = state.nowPlaying;
    state.nowPlaying = meta;

    if (meta?.kind === 'song' && meta?.title) {
      const nextKey = buildLyricsCacheKey(meta.artist, meta.title);
      if (state.lyrics.key && state.lyrics.key !== nextKey) {
        if (state.lyrics.open) {
          loadLyricsForCurrentTrack();
        } else {
          resetLyricsState({ close: false });
        }
      }
    } else if (state.lyrics.open || state.lyrics.key) {
      resetLyricsState({ close: true });
    }

    // True Squelch: auto-mute or auto-hop only on manual override, deterministic markers, or high-confidence ad breaks
    const isConfidentAd =
      meta.kind === 'ad' &&
      (meta.override === 'ad' ||
        meta.reason === 'spot-block-marker' ||
        meta.reason === 'structured-spot:F' ||
        (typeof meta.confidence === 'number' && meta.confidence >= 0.75));
    const isMetaLost = meta.kind === 'no-meta' || meta.kind === 'worker-unreachable';
    if (isConfidentAd) {
      if (state.squelchMode === 'mute') {
        if (!state.squelchMutedByApp && !state.player.muted) {
          player.squelchFadeOut(1800);
          state.squelchMutedByApp = true;
          squelchMutedAt = Date.now();
          recordDiagEvent('squelch_action', {
            action: 'mute',
            uuid: meta.stationuuid || state.player.station?.stationuuid || '',
            station: state.player.station?.name || '',
            reason: meta.reason || '',
            confidence: typeof meta.confidence === 'number' ? meta.confidence : null,
            override: meta.override || 'auto',
          });
          showToast('Squelched ad break (fading out).');
        }
      } else if (state.squelchMode === 'hop' && meta.override !== 'ad') {
        const list = state.stations.length ? state.stations : state.favourites;
        const now = Date.now();
        if (list.length > 1 && now - lastAutoHopAt >= 5000) {
          lastAutoHopAt = now;
          recordDiagEvent('squelch_action', {
            action: 'hop',
            uuid: meta.stationuuid || state.player.station?.stationuuid || '',
            station: state.player.station?.name || '',
            reason: meta.reason || '',
            confidence: typeof meta.confidence === 'number' ? meta.confidence : null,
            override: meta.override || 'auto',
          });
          showToast('Hopped past ad break.');
          stepStation(1);
          return;
        }
      }
    } else if (isMetaLost && state.squelchMutedByApp) {
      if (squelchMutedAt > 0 && Date.now() - squelchMutedAt > 30_000) {
        player.squelchFadeIn(1200);
        state.squelchMutedByApp = false;
        squelchMutedAt = 0;
        recordDiagEvent('squelch_action', {
          action: 'unmute-watchdog',
          uuid: meta.stationuuid || state.player.station?.stationuuid || '',
          station: state.player.station?.name || '',
          reason: meta.kind,
        });
        showToast('Squelch unmuted (metadata lost).');
      }
    } else if (!isMetaLost && meta.kind !== 'ad' && state.squelchMutedByApp) {
      player.squelchFadeIn(1200);
      state.squelchMutedByApp = false;
      squelchMutedAt = 0;
      showToast('Music back — fading in.');
    }

    if (meta.kind === 'song' && meta.title) {
      const display = meta.artist ? `${meta.artist} — ${meta.title}` : meta.title;
      state.knownTracks[meta.stationuuid] = display;

      const sameTrackAsPrev =
        prevNp?.kind === 'song' &&
        (prevNp?.title || '').toLowerCase() === (meta.title || '').toLowerCase() &&
        (prevNp?.artist || '').toLowerCase() === (meta.artist || '').toLowerCase() &&
        prevNp?.stationuuid === meta.stationuuid;

      if (sameTrackAsPrev && prevNp?.deepLinks) {
        meta.deepLinks = { ...prevNp.deepLinks, ...(meta.deepLinks || {}) };
        if (!meta.trackViewUrl && prevNp.trackViewUrl) {
          meta.trackViewUrl = prevNp.trackViewUrl;
        }
      }

      if (
        !state.dataSaver &&
        meta.artist &&
        meta.title &&
        !meta.deepLinks?.youtubeMusic
      ) {
        const targetUuid = meta.stationuuid;
        const targetArtist = meta.artist;
        const targetTitle = meta.title;
        fetchTrackDeepLinks({
          workerBaseUrl: state.workerUrl,
          artist: targetArtist,
          title: targetTitle,
        })
          .then((res) => {
            if (!res?.found || !res.links) return;
            const merged = { ...(meta.deepLinks || {}), ...res.links };
            if (
              state.player.station?.stationuuid === targetUuid &&
              state.nowPlaying?.kind === 'song' &&
              (state.nowPlaying?.artist || '') === targetArtist &&
              (state.nowPlaying?.title || '') === targetTitle
            ) {
              state.nowPlaying = {
                ...state.nowPlaying,
                deepLinks: { ...(state.nowPlaying.deepLinks || {}), ...merged },
              };
            }
            const histMatch = state.songHistory.find(
              (h) =>
                (h.artist || '').toLowerCase() === (targetArtist || '').toLowerCase() &&
                (h.title || '').toLowerCase() === (targetTitle || '').toLowerCase(),
            );
            if (histMatch) {
              histMatch.deepLinks = { ...(histMatch.deepLinks || {}), ...merged };
              writeStorage('signal_song_history_v1', state.songHistory);
            }
            if (
              state.listenModal &&
              (state.listenModal.artist || '').toLowerCase() === targetArtist.toLowerCase() &&
              (state.listenModal.title || '').toLowerCase() === targetTitle.toLowerCase()
            ) {
              state.listenModal = {
                ...state.listenModal,
                links: { ...(state.listenModal.links || {}), ...merged },
              };
              if (!document.hidden) render();
            }
          })
          .catch(() => {});
      }

      const prev = state.songHistory[0];
      const sameTitle = (prev?.title || '').toLowerCase() === (meta.title || '').toLowerCase();
      const sameArtist = (prev?.artist || '').toLowerCase() === (meta.artist || '').toLowerCase();
      if (!prev || !sameTitle || !sameArtist) {
        state.songHistory = [
          {
            title: meta.title,
            artist: meta.artist,
            stationName: state.player.station?.name || '',
            stationuuid: meta.stationuuid,
            trackViewUrl: meta.trackViewUrl || '',
            deepLinks: meta.deepLinks ? { ...meta.deepLinks } : null,
            ts: Date.now(),
          },
          ...state.songHistory,
        ].slice(0, 100);
        writeStorage('signal_song_history_v1', state.songHistory);
      } else if (meta.deepLinks || meta.trackViewUrl) {
        prev.trackViewUrl = meta.trackViewUrl || prev.trackViewUrl || '';
        prev.deepLinks = { ...(prev.deepLinks || {}), ...(meta.deepLinks || {}) };
        writeStorage('signal_song_history_v1', state.songHistory);
      }

      player.updateMediaSession({
        title: meta.title,
        artist: meta.artist,
        album: state.player.station?.name || 'SQUELCH',
        artworkUrl: meta.artworkUrl || state.stationThumb,
      });

      await retintFromVisual(meta.artworkUrl || state.stationThumb, `${meta.artist}-${meta.title}`);
    } else if (meta.kind === 'show') {
      state.knownTracks[meta.stationuuid] = meta.title || state.player.station?.name || '';
      player.updateMediaSession({
        title: meta.title || state.player.station?.name || 'SQUELCH',
        artist: meta.artist || 'Live show',
        album: state.player.station?.name || 'SQUELCH',
        artworkUrl: state.stationThumb,
      });
      await retintFromVisual(state.stationThumb, meta.title || state.player.station?.name || 'show');
    } else if (meta.kind === 'ad') {
      state.knownTracks[meta.stationuuid] = CONFIG.copy.adHeadline;
      player.updateMediaSession({
        title: CONFIG.copy.adHeadline,
        artist: state.player.station?.name || 'SQUELCH',
        album: 'Live radio',
        artworkUrl: state.stationThumb,
      });
      await retintFromVisual(state.stationThumb, state.player.station?.name || 'ad');
    } else if (meta.kind === 'talk') {
      state.knownTracks[meta.stationuuid] = CONFIG.copy.talkHeadline;
      player.updateMediaSession({
        title: CONFIG.copy.talkHeadline,
        artist: state.player.station?.name || 'SQUELCH',
        album: 'Live radio',
        artworkUrl: state.stationThumb,
      });
      await retintFromVisual(state.stationThumb, state.player.station?.name || 'talk');
    } else if (meta.kind === 'live') {
      if (meta.title) state.knownTracks[meta.stationuuid] = meta.title;
      player.updateMediaSession({
        title: meta.title || state.player.station?.name || 'SQUELCH',
        artist: state.player.station?.name || 'Live radio',
        album: 'SQUELCH',
        artworkUrl: state.stationThumb,
      });
    }

    scrobbler.onMetadata(meta, state.player.status);
    state.listenbrainzQueueCount = scrobbler.getQueueLength();

    if (!document.hidden) render();
  },
});

// Audio player engine
const player = createAudioPlayer({
  getWorkerUrl: () => state.workerUrl,
  onStateChange: (pState) => {
    const prevStatus = state.player.status;
    state.player = pState;
    state.stats = readStorage('signal_stats_v1', {});

    if (pState.status === 'playing' && prevStatus !== 'playing' && pState.station) {
      nowPlayingCtrl.start(pState.station);
    } else if (pState.status === 'paused' || pState.status === 'idle' || pState.status === 'dead-air') {
      state.squelchMutedByApp = false;
      squelchMutedAt = 0;
      nowPlayingCtrl.stop();
    }

    scrobbler.onPlayerState(pState.status);
    state.listenbrainzQueueCount = scrobbler.getQueueLength();

    if (!suppressNextRender) render();
  },
  onHlsMetadata: (rawTitle) => {
    nowPlayingCtrl.pushHlsMetadata(rawTitle);
  },
  onPrevStation: () => stepStation(-1),
  onNextStation: () => stepStation(1),
});

function playStation(station) {
  if (!station) return;
  const targetUuid = station.stationuuid;
  nowPlayingCtrl.stop();
  scrobbler.stop();
  state.nowPlaying = null;
  resetLyricsState({ close: true });
  state.stationThumb = '';
  state.listenModal = null;
  if (state.squelchMutedByApp) {
    player.cancelSquelchFade({ restoreVolume: true });
    state.squelchMutedByApp = false;
    squelchMutedAt = 0;
  }
  pushRecent(station);
  pingStationClick(targetUuid);

  const wasPanel = state.mobilePanel === 'panel';
  state.mobilePanel = 'poster';
  syncBrowserHistory({ push: wasPanel, stationUuid: targetUuid });

  // Start audio synchronously inside the user gesture BEFORE any async awaits
  player.play(station);
  render();

  resolveStationThumbnail(station, {
    workerBaseUrl: state.workerUrl,
    dataSaver: state.dataSaver,
    accentHex: state.accentHex,
  })
    .then(async (thumb) => {
      if (state.player.station?.stationuuid !== targetUuid) return;
      state.stationThumb = thumb;
      await retintFromVisual(thumb, station.name);
      if (state.player.station?.stationuuid !== targetUuid) return;
      player.updateMediaSession({
        title: state.nowPlaying?.kind === 'song' ? state.nowPlaying.title : station.name,
        artist:
          state.nowPlaying?.kind === 'song'
            ? state.nowPlaying.artist
            : [station.countrycode, station.codec].filter(Boolean).join(' · ') || 'Live radio',
        album: 'SQUELCH',
        artworkUrl: (state.nowPlaying?.kind === 'song' && state.nowPlaying.artworkUrl) || thumb,
      });
      if (!document.hidden) render();
    })
    .catch(() => {});
}

function stepStation(delta) {
  const list = state.stations.length ? state.stations : state.favourites;
  if (!list.length) return;
  const idx = list.findIndex((s) => s.stationuuid === state.player.station?.stationuuid);
  const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
  state.dialIndex = nextIdx;
  playStation(list[nextIdx]);
}

async function loadStations() {
  if (searchAbort) searchAbort.abort();
  const controller = new AbortController();
  searchAbort = controller;

  state.loadingStations = true;
  state.stationsError = '';
  render();

  try {
    const f = state.filters;
    if (f.preset === 'near') {
      const pos = await new Promise((resolve, reject) => {
        if (!navigator.geolocation) return reject(new Error('Geolocation is unavailable in this browser.'));
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 8000 });
      });
      if (controller.signal.aborted) return;
      state.stations = await findStationsNear(pos.coords.latitude, pos.coords.longitude, {
        countrycode: f.countrycode,
        signal: controller.signal,
        dataSaver: state.dataSaver,
      });
    } else {
      const orderMap = {
        trending: 'clicktrend',
        topvote: 'votes',
        popular: 'clickcount',
      };
      state.stations = await searchStations(
        {
          name: f.name,
          countrycode: f.countrycode,
          language: f.language,
          tag: f.tag,
          codec: f.codec,
          bitrateMin: f.bitrateMin,
          order: orderMap[f.preset] || 'clickcount',
        },
        { signal: controller.signal, dataSaver: state.dataSaver },
      );
    }
    if (controller.signal.aborted) return;
    if (state.stations.length > 0) {
      writeStorage('signal_last_stations_v1', state.stations.slice(0, 40));
      livePreviewProber.probeStations(state.stations);
    }
    state.dialIndex = 0;
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) return;
    state.stationsError = err?.message || 'Could not reach Radio Browser servers.';
  } finally {
    if (!controller.signal.aborted) {
      state.loadingStations = false;
      render();
    }
  }
}

function renderRightPanel() {
  switch (state.activeTab) {
    case 'library':
      return renderLibraryView(state);
    case 'history':
      return renderHistoryView(state);
    case 'settings':
      return renderSettingsView(state);
    case 'browse':
    default:
      return renderBrowseView(state);
  }
}

function render() {
  const prevLyricsScroll = appEl.querySelector('.poster-lyrics-body')?.scrollTop || 0;
  const posterHtml = renderNowPlayingPoster({
    player: state.player,
    nowPlaying: state.nowPlaying,
    stationThumb: state.stationThumb,
    isFavourite: isFavourite(state.player.station?.stationuuid),
    offline: state.offline,
    accentHex: state.accentHex,
    stationOverride: state.player.station ? (state.stationOverrides[state.player.station.stationuuid] || 'auto') : 'auto',
    lyrics: state.lyrics,
  });

  const panelHtml = renderRightPanel();

  appEl.innerHTML = `
    <div class="swiss-shell" data-mobile-panel="${state.mobilePanel}">
      <div class="col-poster">
        ${posterHtml}
      </div>

      <div class="col-directory">
        <header class="masthead">
          <div class="masthead-brand">
            <span class="brand-mark">SQUELCH</span>
          </div>
          <div class="masthead-actions">
            ${state.dataSaver ? `<span class="badge-mini">Data saver</span>` : ''}
            <button class="btn-icon-bare" data-action="toggle-theme" aria-label="Toggle dark mode" title="Toggle dark mode (D)">
              ${ICONS.theme}
            </button>
          </div>
        </header>

        <nav class="tab-bar" role="tablist" aria-label="Sections">
          <button class="tab-btn ${state.activeTab === 'browse' ? 'is-active' : ''}" role="tab" aria-selected="${state.activeTab === 'browse'}" data-action="set-tab" data-tab="browse">
            Directory
          </button>
          <button class="tab-btn ${state.activeTab === 'library' ? 'is-active' : ''}" role="tab" aria-selected="${state.activeTab === 'library'}" data-action="set-tab" data-tab="library">
            Saved (${state.favourites.length})
          </button>
          <button class="tab-btn ${state.activeTab === 'history' ? 'is-active' : ''}" role="tab" aria-selected="${state.activeTab === 'history'}" data-action="set-tab" data-tab="history">
            Log
          </button>
          <button class="tab-btn ${state.activeTab === 'settings' ? 'is-active' : ''}" role="tab" aria-selected="${state.activeTab === 'settings'}" data-action="set-tab" data-tab="settings">
            Tools
          </button>
        </nav>

        <main class="panel-body">
          ${panelHtml}
        </main>
      </div>

      <nav class="mobile-dock" aria-label="Mobile view switch">
        <button class="dock-btn ${state.mobilePanel === 'poster' ? 'is-active' : ''}" data-action="mobile-panel" data-panel="poster">
          Now playing
        </button>
        <button class="dock-btn ${state.mobilePanel === 'panel' ? 'is-active' : ''}" data-action="mobile-panel" data-panel="panel">
          Stations
        </button>
      </nav>
    </div>
    ${renderListenModal(state.listenModal)}
    ${renderSquelchHelpModal(state.squelchHelpOpen)}
    ${renderOverrideModal({
      open: state.overrideModalOpen,
      station: state.player.station,
      nowPlaying: state.nowPlaying,
      currentOverride: state.player.station ? (state.stationOverrides[state.player.station.stationuuid] || 'auto') : 'auto',
    })}
    <div id="signal-toast" class="signal-toast ${state.toast ? 'is-visible' : ''}" role="status" aria-live="polite">
      <span class="toast-text">${escapeHtml(state.toast)}</span>
      <button type="button" class="toast-close-btn" data-action="dismiss-toast" aria-label="Dismiss message">${ICONS.close}</button>
    </div>
  `;
  if (prevLyricsScroll > 0) {
    const bodyEl = appEl.querySelector('.poster-lyrics-body');
    if (bodyEl) bodyEl.scrollTop = prevLyricsScroll;
  }
}

// Android / Browser Back button SPA navigation
window.addEventListener('popstate', (e) => {
  if (state.overrideModalOpen) {
    state.overrideModalOpen = false;
    render();
    return;
  }
  if (state.squelchHelpOpen) {
    state.squelchHelpOpen = false;
    render();
    return;
  }
  if (state.listenModal) {
    state.listenModal = null;
    render();
    return;
  }
  const nav = e.state;
  if (nav && nav.signalNav) {
    state.mobilePanel = nav.mobilePanel || 'poster';
    state.activeTab = nav.activeTab || 'browse';
    render();
  }
});

// Event delegation
appEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  switch (action) {
    case 'toggle-play':
      player.togglePlay();
      break;
    case 'retry-play':
      player.retry();
      break;
    case 'prev-station':
      stepStation(-1);
      break;
    case 'next-station':
      stepStation(1);
      break;
    case 'toggle-mute':
      state.squelchMutedByApp = false;
      squelchMutedAt = 0;
      player.toggleMute();
      break;
    case 'toggle-fav': {
      const s = state.player.station;
      if (!s) return;
      if (isFavourite(s.stationuuid)) {
        state.favourites = state.favourites.filter((f) => f.stationuuid !== s.stationuuid);
        showToast('Removed from Saved.');
      } else {
        state.favourites = [s, ...state.favourites];
        showToast('Saved station.');
      }
      writeStorage('signal_favs_v1', state.favourites);
      render();
      break;
    }
    case 'toggle-edit-saved':
      state.editingSaved = !state.editingSaved && state.favourites.length > 0;
      render();
      break;
    case 'remove-fav': {
      const uuid = btn.dataset.uuid;
      if (!uuid) break;
      state.favourites = state.favourites.filter((f) => f.stationuuid !== uuid);
      if (state.favourites.length === 0) state.editingSaved = false;
      writeStorage('signal_favs_v1', state.favourites);
      showToast('Removed from Saved.');
      render();
      break;
    }
    case 'share-station': {
      const s = state.player.station;
      if (!s) return;
      const shareUrl = `${window.location.origin}${window.location.pathname}?station=${encodeURIComponent(s.stationuuid)}`;
      const npText =
        state.nowPlaying?.kind === 'song'
          ? `${state.nowPlaying.artist} — ${state.nowPlaying.title} on ${s.name}`
          : `Listening to ${s.name}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: 'SQUELCH', text: npText, url: shareUrl });
          return;
        } catch {
          // User cancelled or unsupported -> fall back to clipboard
        }
      }
      try {
        await navigator.clipboard.writeText(`${npText}\n${shareUrl}`);
        showToast('Copied station link.');
      } catch {
        showToast(shareUrl);
      }
      break;
    }
    case 'toggle-lyrics': {
      if (state.lyrics.open) {
        state.lyrics.open = false;
        render();
      } else {
        loadLyricsForCurrentTrack();
      }
      break;
    }
    case 'close-lyrics': {
      state.lyrics.open = false;
      render();
      appEl.querySelector('[data-action="toggle-lyrics"]')?.focus();
      break;
    }
    case 'retry-lyrics': {
      loadLyricsForCurrentTrack({ bypassCache: true });
      break;
    }
    case 'open-listen-modal': {
      lastModalTrigger = btn;
      const source = btn.dataset.source || 'now-playing';
      const isCurrentTrack = source !== 'history';
      const histIdx = Number(btn.dataset.historyIndex);
      const histItem =
        source === 'history' && Number.isInteger(histIdx) ? state.songHistory[histIdx] : null;
      const sourceLinks = isCurrentTrack
        ? state.nowPlaying?.deepLinks || null
        : histItem?.deepLinks || null;
      const trackArtist = isCurrentTrack
        ? state.nowPlaying?.artist || ''
        : histItem?.artist || '';
      const trackTitle = isCurrentTrack
        ? state.nowPlaying?.title || ''
        : histItem?.title || '';

      state.listenModal = {
        query: btn.dataset.query || '',
        label: btn.dataset.label || btn.dataset.query || '',
        artist: trackArtist,
        title: trackTitle,
        links: sourceLinks ? { ...sourceLinks } : null,
      };
      syncBrowserHistory({ push: true });
      render();
      appEl.querySelector('.modal-card a, .modal-card button')?.focus();

      if (
        !state.dataSaver &&
        trackArtist &&
        trackTitle &&
        !sourceLinks?.youtubeMusic
      ) {
        fetchTrackDeepLinks({
          workerBaseUrl: state.workerUrl,
          artist: trackArtist,
          title: trackTitle,
        })
          .then((res) => {
            if (!res?.found || !res.links) return;
            if (histItem) {
              histItem.deepLinks = { ...(histItem.deepLinks || {}), ...res.links };
              writeStorage('signal_song_history_v1', state.songHistory);
            }
            if (
              state.listenModal &&
              (state.listenModal.artist || '').toLowerCase() === trackArtist.toLowerCase() &&
              (state.listenModal.title || '').toLowerCase() === trackTitle.toLowerCase()
            ) {
              state.listenModal = {
                ...state.listenModal,
                links: { ...(state.listenModal.links || {}), ...res.links },
              };
              if (!document.hidden) render();
            }
          })
          .catch(() => {});
      }
      break;
    }
    case 'close-listen-modal': {
      if (btn.classList.contains('modal-backdrop') && e.target !== btn) break;
      state.listenModal = null;
      render();
      const restoreTarget = lastModalTrigger;
      lastModalTrigger = null;
      if (restoreTarget && restoreTarget.isConnected) {
        restoreTarget.focus();
      } else {
        appEl.querySelector('[data-action="open-listen-modal"]')?.focus();
      }
      break;
    }
    case 'open-squelch-help':
      state.squelchHelpOpen = true;
      syncBrowserHistory({ push: true });
      render();
      break;
    case 'close-squelch-help': {
      if (btn.classList.contains('modal-backdrop') && e.target !== btn) break;
      state.squelchHelpOpen = false;
      render();
      break;
    }
    case 'open-override-modal':
      state.overrideModalOpen = true;
      syncBrowserHistory({ push: true });
      render();
      break;
    case 'close-override-modal': {
      if (btn.classList.contains('modal-backdrop') && e.target !== btn) break;
      state.overrideModalOpen = false;
      render();
      break;
    }
    case 'set-station-override': {
      const s = state.player.station;
      if (!s) return;
      const mode = btn.dataset.override || 'auto';
      const fromOverride = state.stationOverrides[s.stationuuid] || 'auto';
      recordDiagEvent('override_change', {
        uuid: s.stationuuid,
        station: s.name || '',
        fromOverride,
        toOverride: mode,
        predictedKind: state.nowPlaying?.kind || '',
        predictedReason: state.nowPlaying?.reason || '',
        predictedConf: typeof state.nowPlaying?.confidence === 'number' ? state.nowPlaying.confidence : null,
        raw: state.nowPlaying?.raw || '',
      });
      if (mode === 'auto') {
        delete state.stationOverrides[s.stationuuid];
      } else {
        state.stationOverrides[s.stationuuid] = mode;
      }
      writeStorage('signal_overrides_v1', state.stationOverrides);
      state.overrideModalOpen = false;
      nowPlayingCtrl.reclassify();
      showToast(mode === 'auto' ? 'Reset to Auto.' : 'Override saved: ' + mode.charAt(0).toUpperCase() + mode.slice(1) + '.');
      render();
      break;
    }
    case 'copy-flag-report': {
      const np = state.nowPlaying;
      const report = {
        station: state.player.station?.name || '',
        uuid: state.player.station?.stationuuid || '',
        tags: state.player.station?.tags || [],
        raw: np?.raw || '',
        kind: np?.kind || '',
        reason: np?.reason || '',
        artist: np?.artist || '',
        title: np?.title || '',
        override: np?.override || (state.player.station ? (state.stationOverrides[state.player.station.stationuuid] || 'auto') : 'auto'),
        confidence: typeof np?.confidence === 'number' ? np.confidence : null,
        probabilities: np?.probabilities || null,
        artworkStatus: np?.artworkStatus || 'none',
        artworkSource: np?.artworkSource || '',
        stationHeaders: np?.stationHeaders || null,
        songSpot: np?.songSpot ?? null,
        aiEnabled: Boolean(state.aiEnabled),
        aiProvider: state.aiProvider || 'auto',
        ts: new Date().toISOString(),
      };
      recordDiagEvent('flag_report', report);
      try {
        await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
        showToast('Report copied.');
      } catch {
        showToast('Could not copy report.');
      }
      break;
    }
    case 'export-poster-card': {
      const s = state.player.station;
      const np = state.nowPlaying;
      const headline =
        np?.kind === 'song'
          ? np.title
          : np?.kind === 'show'
            ? np.title || s?.name || 'SQUELCH'
            : np?.kind === 'ad'
              ? CONFIG.copy.adHeadline
              : np?.kind === 'talk'
                ? CONFIG.copy.talkHeadline
                : s?.name || 'SQUELCH';
      const subline =
        np?.kind === 'song'
          ? np.artist
          : np?.kind === 'show'
            ? np.artist || s?.name || 'Ads not included'
            : np?.kind === 'ad'
              ? CONFIG.copy.adSubline
              : s?.name || 'Ads not included';
      let dataUrl;
      try {
        dataUrl = exportShareCardPng({
          headline,
          subline,
          stationName: s?.name || 'SQUELCH',
          metaLine: [s?.countrycode, s?.codec, s?.bitrate ? `${s.bitrate} kbps` : null].filter(Boolean).join(' / '),
          accentHex: state.accentHex,
        });
      } catch {
        showToast('Could not export poster PNG.');
        break;
      }
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `squelch-poster-${Date.now()}.png`;
      a.click();
      showToast('Poster PNG saved.');
      break;
    }
    case 'export-poster-format': {
      const s = state.player.station;
      const np = state.nowPlaying;
      const format = btn.dataset.format || 'story';
      const headline =
        np?.kind === 'song'
          ? np.title
          : np?.kind === 'show'
            ? np.title || s?.name || 'SQUELCH'
            : np?.kind === 'ad'
              ? CONFIG.copy.adHeadline
              : np?.kind === 'talk'
                ? CONFIG.copy.talkHeadline
                : s?.name || 'SQUELCH';
      const subline =
        np?.kind === 'song'
          ? np.artist
          : np?.kind === 'show'
            ? np.artist || s?.name || 'Ads not included'
            : np?.kind === 'ad'
              ? CONFIG.copy.adSubline
              : s?.name || 'Ads not included';
      let dataUrl;
      try {
        dataUrl = await exportCollectorPosterPng({
          format,
          headline,
          subline,
          stationName: s?.name || 'SQUELCH',
          metaLine: [s?.countrycode, s?.codec, s?.bitrate ? `${s.bitrate} kbps` : null].filter(Boolean).join(' / '),
          accentHex: state.accentHex,
          artworkUrl: (state.nowPlaying?.kind === 'song' && state.nowPlaying.artworkUrl) || state.stationThumb || '',
        });
      } catch {
        showToast('Could not export poster PNG.');
        break;
      }
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `squelch-${format}-${Date.now()}.png`;
      a.click();
      showToast('Poster PNG saved.');
      break;
    }
    case 'export-receipt-png': {
      const receipt = computeWeeklyReceipt({
        songHistory: state.songHistory,
        stats: state.stats,
        favourites: state.favourites,
      });
      let dataUrl;
      try {
        dataUrl = exportPressingReceiptPng(receipt, state.accentHex);
      } catch {
        showToast('Could not export pressing receipt.');
        break;
      }
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `squelch-receipt-${receipt.weekKey}.png`;
      a.click();
      showToast('Pressing receipt saved.');
      break;
    }
    case 'copy-badge-md': {
      const s = state.player.station;
      if (!s?.stationuuid || !RADIO_BROWSER_UUID_RE.test(s.stationuuid)) {
        showToast('Live badges require a Radio Browser station.');
        break;
      }
      const workerBase = String(state.workerUrl || '').replace(/\/+$/, '');
      if (!workerBase) {
        showToast('Worker URL is not configured.');
        break;
      }
      const md = `[![SQUELCH](${workerBase}/api/badge/${encodeURIComponent(s.stationuuid)}.svg)](${window.location.origin}${window.location.pathname}?station=${encodeURIComponent(s.stationuuid)})`;
      try {
        await navigator.clipboard.writeText(md);
        showToast('Live badge Markdown copied.');
      } catch {
        showToast(md);
      }
      break;
    }
    case 'set-squelch-mode': {
      const mode = btn.dataset.mode || 'off';
      state.squelchMode = mode;
      writeStorage('signal_squelch_mode_v1', mode);
      if (mode !== 'mute' && state.squelchMutedByApp) {
        player.cancelSquelchFade({ restoreVolume: true });
        state.squelchMutedByApp = false;
        squelchMutedAt = 0;
      }
      showToast(`Squelch mode: ${mode}.`);
      render();
      break;
    }
    case 'toggle-vibe-mode': {
      state.vibeMode = !state.vibeMode;
      if (!state.vibeMode) {
        vibeRequestToken += 1;
        state.vibeLoading = false;
        state.vibeNote = '';
      }
      const toggleBtn = document.getElementById('vibe-toggle-btn');
      if (toggleBtn) {
        toggleBtn.classList.toggle('is-active', state.vibeMode);
        toggleBtn.setAttribute('aria-pressed', String(state.vibeMode));
      }
      const searchInput = document.getElementById('station-search-input');
      if (searchInput) {
        searchInput.placeholder = state.vibeMode
          ? 'Describe a mood (e.g. rainy Tokyo jazz, 192k+)...'
          : 'Search stations...';
      }
      const submitBtn = document.getElementById('search-submit-btn');
      if (submitBtn) {
        submitBtn.textContent = state.vibeMode ? 'Match' : 'Go';
      }
      const noteBanner = document.getElementById('vibe-note-banner');
      if (noteBanner) {
        noteBanner.hidden = !state.vibeNote;
        noteBanner.textContent = state.vibeNote;
      }
      break;
    }
    case 'export-m3u': {
      const m3u = exportStationsToM3u(state.favourites);
      const blob = new Blob([m3u], { type: 'audio/x-mpegurl;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'squelch-saved.m3u';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      showToast('M3U playlist exported.');
      break;
    }
    case 'play-station': {
      const station = findStationByUuidLocal(btn.dataset.uuid);
      if (station) playStation(station);
      break;
    }
    case 'set-preset': {
      const targetPreset = btn.dataset.preset;
      if (state.filters.preset === targetPreset && state.stations.length > 0 && !state.stationsError) {
        break;
      }
      state.filters.preset = targetPreset;
      vibeRequestToken += 1;
      state.vibeLoading = false;
      state.vibeNote = '';
      loadStations();
      break;
    }
    case 'toggle-browse-mode':
      state.browseMode = state.browseMode === 'dial' ? 'list' : 'dial';
      state.stationsError = '';
      render();
      break;
    case 'dismiss-toast':
      if (toastTimer) clearTimeout(toastTimer);
      state.toast = '';
      renderToast();
      break;
    case 'dismiss-error':
      state.stationsError = '';
      render();
      break;
    case 'clear-filters':
      state.filters = {
        name: '',
        countrycode: '',
        language: '',
        tag: '',
        codec: '',
        bitrateMin: '',
        preset: 'trending',
        open: true,
      };
      vibeRequestToken += 1;
      state.vibeLoading = false;
      state.vibeNote = '';
      loadStations();
      break;
    case 'reload-stations':
      loadStations();
      break;
    case 'set-tab': {
      const nextTab = btn.dataset.tab;
      if (state.activeTab === nextTab) break;
      if (state.activeTab === 'browse' && nextTab !== 'browse') {
        livePreviewProber.cancel();
      }
      state.activeTab = nextTab;
      if (nextTab !== 'library') state.editingSaved = false;
      syncBrowserHistory({ push: true });
      if (nextTab === 'settings') refreshAiStatus();
      render();
      break;
    }
    case 'mobile-panel': {
      const nextPanel = btn.dataset.panel;
      if (state.mobilePanel === nextPanel) break;
      state.mobilePanel = nextPanel;
      syncBrowserHistory({ push: true });
      render();
      break;
    }
    case 'toggle-theme':
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      writeStorage('signal_theme_v1', state.theme);
      applyTheme();
      render();
      break;
    case 'toggle-data-saver':
      state.dataSaver = !state.dataSaver;
      if (state.dataSaver) livePreviewProber.cancel();
      writeStorage('signal_data_saver_v1', state.dataSaver);
      showToast(state.dataSaver ? 'Data saver on.' : 'Data saver off.');
      render();
      break;
    case 'toggle-ai':
      state.aiEnabled = !state.aiEnabled;
      writeStorage('signal_ai_enabled_v1', state.aiEnabled);
      showToast(state.aiEnabled ? 'AI metadata assist on.' : 'AI metadata assist off.');
      if (state.aiEnabled) nowPlayingCtrl.reclassify();
      render();
      break;
    case 'set-ai-provider': {
      const nextProvider = btn.dataset.provider || 'auto';
      if (state.aiProvider === nextProvider) break;
      state.aiProvider = nextProvider;
      writeStorage('signal_ai_provider_v1', nextProvider);
      showToast(`AI provider: ${nextProvider}.`);
      if (state.aiEnabled) nowPlayingCtrl.reclassify();
      render();
      break;
    }
    case 'refresh-ai-status':
      showToast('Checking AI APIs...');
      refreshAiStatus();
      break;
    case 'clear-ai-cache':
      clearAiCache();
      showToast('AI cache cleared.');
      render();
      break;
    case 'export-diag': {
      const snapshot = exportDiagSnapshot({
        theme: state.theme,
        squelchMode: state.squelchMode,
        aiEnabled: state.aiEnabled,
        aiProvider: state.aiProvider,
        dataSaver: state.dataSaver,
      });
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `squelch-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      showToast('Diagnostics exported.');
      break;
    }
    case 'clear-diag':
      clearDiagEvents();
      showToast('Diagnostics cleared.');
      render();
      break;
    case 'set-sleep': {
      const mins = Number(btn.dataset.mins);
      player.setSleepTimer(mins);
      showToast(mins > 0 ? `Sleep timer: ${mins} min.` : 'Sleep timer cancelled.');
      break;
    }
    case 'extend-sleep': {
      player.extendSleepTimer(15);
      showToast('Sleep timer extended +15 min.');
      break;
    }
    case 'export-favs': {
      const blob = new Blob([JSON.stringify(state.favourites, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `squelch-favourites-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      showToast('Saved stations exported.');
      break;
    }
    case 'trigger-import-favs': {
      importFileInput.value = '';
      importFileInput.click();
      break;
    }
    case 'clear-recent':
      state.recent = [];
      writeStorage('signal_recent_v1', []);
      render();
      break;
    case 'clear-history':
      state.songHistory = [];
      writeStorage('signal_song_history_v1', []);
      render();
      break;
    case 'toggle-listenbrainz-scrobble':
      state.listenbrainz = {
        ...state.listenbrainz,
        enabled: !state.listenbrainz?.enabled,
      };
      writeStorage('signal_listenbrainz_v1', state.listenbrainz);
      if (state.listenbrainz.enabled) {
        if (state.nowPlaying) scrobbler.onMetadata(state.nowPlaying, state.player.status);
        scrobbler.flushQueue();
      } else {
        scrobbler.stop({ finalize: false });
      }
      state.listenbrainzQueueCount = scrobbler.getQueueLength();
      showToast(state.listenbrainz.enabled ? 'ListenBrainz scrobbling enabled.' : 'ListenBrainz scrobbling paused.');
      render();
      break;
    case 'listenbrainz-disconnect':
      state.listenbrainz = {
        token: '',
        username: '',
        enabled: true,
        scrobbleCount: 0,
        lastScrobbled: '',
      };
      try {
        localStorage.removeItem('signal_listenbrainz_v1');
        localStorage.removeItem('signal_listenbrainz_queue_v1');
      } catch {
        // ignore
      }
      scrobbler.stop({ finalize: false });
      state.listenbrainzQueueCount = 0;
      showToast('Disconnected from ListenBrainz.');
      render();
      break;
    default:
      break;
  }
});

appEl.addEventListener(
  'toggle',
  (e) => {
    const el = e.target;
    if (!(el instanceof HTMLDetailsElement)) return;
    if (el.classList.contains('filter-drawer')) {
      state.filters.open = el.open;
    } else if (el.classList.contains('library-tools-drawer')) {
      state.libraryToolsOpen = el.open;
    } else if (el.classList.contains('tools-diag-drawer')) {
      state.toolsDiagOpen = el.open;
    }
  },
  { capture: true },
);

appEl.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-action]');
  if (!form) return;
  e.preventDefault();

  if (form.dataset.action === 'search-submit') {
    const q = String(new FormData(form).get('q') || '').trim();
    if (state.vibeMode) {
      if (!q) return;
      const token = ++vibeRequestToken;
      state.vibeLoading = true;
      render();
      try {
        const res = await fetchVibeMatch({
          workerBaseUrl: state.workerUrl,
          query: q,
          provider: state.aiProvider,
        });
        if (token !== vibeRequestToken) return;
        state.vibeLoading = false;
        if (res.ok) {
          state.filters.name = '';
          state.filters.tag = res.tag || '';
          state.filters.countrycode = res.countrycode || '';
          state.filters.language = res.language || '';
          state.filters.codec = res.codec || '';
          state.filters.bitrateMin = res.bitrateMin ? String(res.bitrateMin) : '';
          state.vibeNote = res.note || '';
          if (state.filters.preset === 'near') state.filters.preset = 'popular';
          loadStations();
        } else {
          showToast(res.error || 'Vibe match failed.');
          render();
        }
      } catch {
        if (token !== vibeRequestToken) return;
        state.vibeLoading = false;
        showToast('Vibe match failed.');
        render();
      }
      return;
    }
    vibeRequestToken += 1;
    state.vibeLoading = false;
    state.vibeNote = '';
    state.filters.name = q;
    if (state.filters.preset === 'near') state.filters.preset = 'popular';
    loadStations();
  } else if (form.dataset.action === 'add-custom-stream') {
    const fd = new FormData(form);
    const streamUrl = String(fd.get('streamUrl') || '').trim();
    const streamName = String(fd.get('streamName') || '').trim();
    const station = parseCustomStreamUrl(streamUrl, streamName);
    if (!station) {
      showToast('Enter a valid http(s) stream URL.');
      return;
    }
    if (state.favourites.some((f) => f.stationuuid === station.stationuuid)) {
      showToast('Stream already in Saved.');
      return;
    }
    state.favourites = [station, ...state.favourites];
    writeStorage('signal_favs_v1', state.favourites);
    form.reset();
    showToast('Custom stream saved.');
    render();
  } else if (form.dataset.action === 'listenbrainz-connect') {
    const token = String(new FormData(form).get('lbToken') || '').trim();
    if (!token) {
      showToast('Paste your ListenBrainz user token.');
      return;
    }
    const workerBase = String(state.workerUrl || '').replace(/\/+$/, '');
    if (!workerBase) {
      showToast('Worker URL is not configured.');
      return;
    }
    try {
      const res = await fetch(`${workerBase}/api/listenbrainz/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => null);
      if (data?.valid) {
        state.listenbrainz = {
          token,
          username: data.username,
          enabled: true,
          scrobbleCount: state.listenbrainz?.scrobbleCount || 0,
          lastScrobbled: '',
        };
        writeStorage('signal_listenbrainz_v1', state.listenbrainz);
        form.reset();
        if (state.nowPlaying) scrobbler.onMetadata(state.nowPlaying, state.player.status);
        scrobbler.flushQueue();
        state.listenbrainzQueueCount = scrobbler.getQueueLength();
        showToast(`Connected to ListenBrainz as @${data.username}.`);
        render();
      } else {
        showToast(data?.error || 'Invalid ListenBrainz token.');
      }
    } catch {
      showToast('Could not validate ListenBrainz token.');
    }
  }
});

// Persistent hidden file input mounted outside #app so visibilitychange/render()
// while the mobile OS file picker is open never detaches it before 'change' fires.
const importFileInput = document.createElement('input');
importFileInput.type = 'file';
importFileInput.accept = '.json,.m3u,.m3u8,.pls,application/json,text/plain';
importFileInput.hidden = true;
document.body.appendChild(importFileInput);

async function handleImportFavsFile(file) {
  if (!file) return;
  try {
    const text = (await file.text()).replace(/^\uFEFF/, '');
    const lowerName = (file.name || '').toLowerCase();
    let valid = [];
    if (/\.(m3u8?|pls)$/i.test(lowerName) || /^\s*(#EXTM3U|\[playlist\]|File1=)/im.test(text)) {
      valid = parsePlaylistText(text);
      if (!valid.length) throw new Error('No valid streams found in playlist.');
    } else {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.stations)
          ? parsed.stations
          : Array.isArray(parsed?.favourites)
            ? parsed.favourites
            : parsed && typeof parsed === 'object'
              ? [parsed]
              : null;
      if (!list) throw new Error('Expected a JSON array of stations.');
      for (const s of list) {
        if (!s || typeof s !== 'object') continue;
        const streamUrl = isValidHttpUrl(s.url_resolved)
          ? String(s.url_resolved).trim()
          : isValidHttpUrl(s.url)
            ? String(s.url).trim()
            : '';
        if (!streamUrl) continue;
        if (typeof s.stationuuid === 'string' && s.stationuuid.trim()) {
          valid.push({ ...s, url_resolved: streamUrl });
        } else {
          const normalized = parseCustomStreamUrl(streamUrl, s.name || '');
          if (normalized) valid.push(normalized);
        }
      }
      if (!valid.length) throw new Error('No valid stations found in JSON.');
    }
    const merged = [...state.favourites];
    let added = 0;
    for (const s of valid) {
      if (!merged.some((m) => m.stationuuid === s.stationuuid)) {
        merged.push(s);
        added += 1;
      }
    }
    state.favourites = merged;
    writeStorage('signal_favs_v1', merged);
    showToast(
      added > 0
        ? `Imported ${added} new ${added === 1 ? 'station' : 'stations'}.`
        : `All ${valid.length} stations already saved.`,
    );
    render();
  } catch (err) {
    showToast(err instanceof SyntaxError ? 'Invalid JSON file.' : err?.message || 'Invalid playlist or JSON file.');
  } finally {
    importFileInput.value = '';
  }
}

importFileInput.addEventListener('change', () => {
  handleImportFavsFile(importFileInput.files?.[0]);
});

appEl.addEventListener('change', async (e) => {
  const el = e.target;

  if (el.dataset.filter) {
    state.filters[el.dataset.filter] = el.value;
    state.filters.open = true;
    loadStations();
    return;
  }
});

function updateDialDomInPlace(idx) {
  const station = state.stations[idx];
  const max = Math.max(1, state.stations.length - 1);
  const pct = state.stations.length > 1 ? (idx / max) * 100 : 0;

  const needle = document.getElementById('dial-needle');
  if (needle) needle.style.left = `${pct}%`;

  const freqEl = document.getElementById('dial-freq');
  if (freqEl) freqEl.textContent = station ? `${(88.1 + idx * 0.5).toFixed(1)} MHz` : '---.- MHz';

  const metaEl = document.getElementById('dial-meta');
  if (metaEl && station) {
    metaEl.textContent = `${station.countrycode || 'Intl'} · ${station.codec || 'Audio'}${station.bitrate ? ` ${station.bitrate}k` : ''}`;
  }

  const nameEl = document.getElementById('dial-station-name');
  if (nameEl && station) nameEl.textContent = formatDisplayStationName(station.name);

  const tagsEl = document.getElementById('dial-station-tags');
  if (tagsEl && station) {
    tagsEl.textContent = (station.tags || []).slice(0, 4).join(' / ') || 'Live radio';
  }

  const tuneBtn = document.getElementById('dial-tune-btn');
  if (tuneBtn && station) tuneBtn.dataset.uuid = station.stationuuid;
}

appEl.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.action === 'set-volume') {
    const val = Number(el.value);
    suppressNextRender = true;
    try {
      player.setVolume(val);
    } finally {
      suppressNextRender = false;
    }
    const muteBtn = appEl.querySelector('[data-action="toggle-mute"]');
    if (muteBtn) {
      muteBtn.setAttribute('aria-label', state.player.muted ? 'Unmute' : 'Mute');
      muteBtn.innerHTML = state.player.muted || state.player.volume === 0 ? ICONS.mute : ICONS.volume;
    }
  } else if (el.dataset.action === 'scrub-dial') {
    const idx = Math.round(Number(el.value));
    state.dialIndex = idx;
    updateDialDomInPlace(idx);
  }
});

// Desktop keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.lyrics.open) {
    state.lyrics.open = false;
    render();
    appEl.querySelector('[data-action="toggle-lyrics"]')?.focus();
    return;
  }
  if (e.key === 'Escape' && state.overrideModalOpen) {
    state.overrideModalOpen = false;
    render();
    return;
  }
  if (e.key === 'Escape' && state.squelchHelpOpen) {
    state.squelchHelpOpen = false;
    render();
    return;
  }
  if (e.key === 'Escape' && state.listenModal) {
    state.listenModal = null;
    render();
    const restoreTarget = lastModalTrigger;
    lastModalTrigger = null;
    if (restoreTarget && restoreTarget.isConnected) {
      restoreTarget.focus();
    } else {
      appEl.querySelector('[data-action="open-listen-modal"]')?.focus();
    }
    return;
  }

  const activeEl = document.activeElement;
  const tag = activeEl?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  if (e.code === 'Space') {
    if (tag === 'BUTTON' || tag === 'A' || activeEl?.getAttribute?.('role') === 'button') return;
    e.preventDefault();
    player.togglePlay();
  } else if (e.key === 'm' || e.key === 'M') {
    state.squelchMutedByApp = false;
    squelchMutedAt = 0;
    player.toggleMute();
  } else if (e.key === '[') {
    stepStation(-1);
  } else if (e.key === ']') {
    stepStation(1);
  } else if (e.key === 'f' || e.key === 'F') {
    const s = state.player.station;
    if (s) {
      if (isFavourite(s.stationuuid)) {
        state.favourites = state.favourites.filter((f) => f.stationuuid !== s.stationuuid);
        if (state.favourites.length === 0) state.editingSaved = false;
        showToast('Removed from Saved.');
      } else {
        state.favourites = [s, ...state.favourites];
        showToast('Saved station.');
      }
      writeStorage('signal_favs_v1', state.favourites);
      render();
    }
  } else if (e.key === '/') {
    e.preventDefault();
    state.activeTab = 'browse';
    state.mobilePanel = 'panel';
    syncBrowserHistory({ push: true });
    render();
    document.getElementById('station-search-input')?.focus();
  } else if (e.key === 'd' || e.key === 'D') {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    writeStorage('signal_theme_v1', state.theme);
    applyTheme();
    render();
  }
});

// Online/offline listeners
window.addEventListener('online', () => {
  state.offline = false;
  showToast('Back online.');
  scrobbler.flushQueue();
  player.checkAndRecover?.();
  if (state.player.status === 'dead-air' && state.player.station) {
    player.retry();
  } else if (state.player.status === 'playing') {
    nowPlayingCtrl.resumeIfUnreachable?.();
  }
  render();
});
window.addEventListener('offline', () => {
  state.offline = true;
  render();
});

// Visibility / wake catch-up
function handleResumeVisible() {
  if (document.hidden) {
    livePreviewProber.cancel();
    return;
  }
  player.checkSleepTimer();
  player.syncStats();
  player.checkAndRecover?.();
  if (state.player.status === 'playing') {
    nowPlayingCtrl.resumeIfUnreachable?.();
  }
  state.stats = readStorage('signal_stats_v1', {});
  render();
}
document.addEventListener('visibilitychange', handleResumeVisible);
window.addEventListener('pageshow', handleResumeVisible);
window.addEventListener('pagehide', () => {
  player.syncStats();
  scrobbler.stop();
});

// Bootstrap
async function boot() {
  applyTheme();
  applyAccentInk(state.accentHex);
  syncBrowserHistory({ push: false });
  render();

  if ('serviceWorker' in navigator) {
    if (['localhost', '127.0.0.1'].includes(window.location.hostname)) {
      navigator.serviceWorker
        .getRegistrations()
        .then((rs) => rs.forEach((r) => r.unregister()))
        .catch(() => {});
    } else {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  // Probe AI API availability in background
  refreshAiStatus().catch(() => {});

  // Load directory facets in background
  getDirectoryFacets()
    .then((facets) => {
      state.facets = facets;
      render();
    })
    .catch(() => {});

  // Handle deep-linked station (?station=<uuid>)
  const params = new URLSearchParams(window.location.search);
  const deepUuid = params.get('station');
  if (deepUuid) {
    getStationByUuid(deepUuid)
      .then((station) => {
        if (station) playStation(station);
      })
      .catch(() => {});
  }

  await loadStations();
}

boot();
