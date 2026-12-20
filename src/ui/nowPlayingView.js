/**
 * Now Playing Poster View — Swiss International Style + 1970s Two-Ink Gig Poster.
 * Supports 5 broadcast states ('song' | 'show' | 'ad' | 'talk' | 'live') + tappable
 * per-station classification override badge (Auto / Track / Show / Talk / Ad).
 */

import { CONFIG } from '../config.js';
import { ICONS } from './icons.js';
import { getStationInitials, hasNonLatinScript } from '../utils/textClean.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RAW_ATTR_GUARD = /\b[a-zA-Z_]{2,24}\s*=\s*["'][^"']*["']/;

export function renderNowPlayingPoster(state) {
  const { player, nowPlaying, stationThumb, isFavourite, offline } = state;
  const station = player.station;

  let headline = CONFIG.copy.idleHeadline;
  let subline = CONFIG.copy.idleSubline;
  let badge = 'Standby';
  let imageUrl = stationThumb || '';
  let isLiveSong = false;
  let isRepeat = false;
  const override = nowPlaying?.override || 'auto';

  if (offline) {
    headline = CONFIG.copy.offlineHeadline;
    subline = CONFIG.copy.offlineSubline;
    badge = 'Offline';
  } else if (!station) {
    headline = CONFIG.copy.idleHeadline;
    subline = CONFIG.copy.idleSubline;
    badge = 'Standby';
  } else if (player.status === 'dead-air') {
    headline = CONFIG.copy.deadAirHeadline;
    subline = player.errorDetail || CONFIG.copy.deadAirSubline;
    badge = 'Dead air';
  } else if (player.status === 'connecting') {
    headline = CONFIG.copy.connectingHeadline;
    subline = station.name;
    badge = 'Tuning';
  } else if (player.status === 'buffering') {
    headline = CONFIG.copy.bufferingHeadline;
    subline = player.errorDetail || CONFIG.copy.bufferingSubline;
    badge = 'Buffering';
  } else if (nowPlaying && nowPlaying.stationuuid === station.stationuuid) {
    if (nowPlaying.kind === 'song') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.artist || station.name;
      badge = player.status === 'playing' ? 'On air · Track' : 'Paused';
      if (nowPlaying.artworkUrl) imageUrl = nowPlaying.artworkUrl;
      isLiveSong = true;
    } else if (nowPlaying.kind === 'show') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.artist || station.name;
      badge = /(?:mini|mega)?mix\b/i.test(headline) ? 'On air · Mix' : 'On air · Show';
      isRepeat = Boolean(nowPlaying.isRepeat);
    } else if (nowPlaying.kind === 'ad') {
      headline = CONFIG.copy.adHeadline;
      subline = CONFIG.copy.adSubline;
      badge = 'On air · Ad';
    } else if (nowPlaying.kind === 'talk') {
      headline = CONFIG.copy.talkHeadline;
      const safeTalkNote =
        nowPlaying.title && nowPlaying.title.length <= 60 && !/[=<>]|https?:/i.test(nowPlaying.title)
          ? ` (${nowPlaying.title})`
          : '';
      subline = `${CONFIG.copy.talkSubline}${safeTalkNote}`;
      badge = 'On air · Talk';
    } else if (nowPlaying.kind === 'live') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.title ? station.name : CONFIG.copy.liveSubline;
      badge = 'On air';
    } else {
      headline = station.name;
      subline = CONFIG.copy.noMetaSubline;
      badge = 'On air';
    }
  } else {
    headline = station.name;
    subline = player.status === 'playing' ? 'Reading stream metadata...' : 'Paused — press Play to resume.';
    badge = player.status === 'playing' ? 'On air' : 'Paused';
  }

  // Hard UI guardrail: never let raw key="value" metadata render as a giant poster headline
  if (RAW_ATTR_GUARD.test(headline)) {
    headline = station?.name || CONFIG.copy.idleHeadline;
  }

  const len = headline.length;
  const sizeClass =
    len <= 10 ? 'poster-title--xl' : len <= 22 ? 'poster-title--lg' : len <= 38 ? 'poster-title--md' : 'poster-title--sm';
  const scriptClass = hasNonLatinScript(headline) ? 'poster-title--nonlatin' : '';

  const isPlaying = player.status === 'playing' || player.status === 'connecting' || player.status === 'buffering';
  const sleepRemainingMin = player.sleepEndsAt
    ? Math.max(1, Math.ceil((player.sleepEndsAt - Date.now()) / 60_000))
    : null;

  const metaParts = station
    ? [
        station.countrycode || 'Intl',
        station.codec || 'Audio',
        station.bitrate ? `${station.bitrate} kbps` : null,
        station.hls ? 'HLS' : 'ICY',
        player.usingProxy ? 'Proxied' : 'Direct',
      ].filter(Boolean)
    : ['No station loaded'];

  const tagsLine = station?.tags?.length ? station.tags.slice(0, 4).join(' / ') : 'Radio • Ads Not Included';
  const monogramInitials = getStationInitials(station?.name || 'FM');

  const artHtml = imageUrl
    ? `<img class="poster-art" src="${escapeHtml(imageUrl)}" alt="${escapeHtml(headline)}" data-monogram="${escapeHtml(monogramInitials)}" onerror="window.__signalSwapPosterMonogram(this)" onload="if(this.naturalWidth<16||this.naturalHeight<16)window.__signalSwapPosterMonogram(this)" />`
    : station
      ? `<div class="poster-monogram" aria-hidden="true"><span>${escapeHtml(monogramInitials)}</span></div>`
      : `<div class="poster-art-empty" aria-hidden="true"><span>FM</span></div>`;

  const overrideLabel = override !== 'auto' ? ` · ${override.charAt(0).toUpperCase()}${override.slice(1)}` : '';

  return `
    <section class="poster-stage" aria-label="Now Playing">
      <div class="poster-top-strip">
        <div class="poster-badge-group">
          <span class="poster-badge ${player.status === 'playing' ? 'is-live' : ''}">${escapeHtml(badge)}</span>
          ${isRepeat ? `<span class="poster-sleep-pill">Repeat</span>` : ''}
        </div>
        <span class="poster-strip-right">
          ${sleepRemainingMin ? `<span class="poster-sleep-pill">Sleep ${sleepRemainingMin}m</span>` : ''}
          ${station ? escapeHtml(station.name) : 'SQUELCH'}
        </span>
      </div>

      <div class="poster-frame">
        <div class="poster-art-wrap">
          ${artHtml}
          <div class="poster-halftone" aria-hidden="true"></div>
        </div>

        <div class="poster-headline-overlay">
          <h1 class="poster-title ${sizeClass} ${scriptClass}" data-text="${escapeHtml(headline)}">${escapeHtml(headline)}</h1>
        </div>
      </div>

      <div class="poster-colophon">
        <div class="poster-artist-row">
          <p class="poster-artist">${escapeHtml(subline)}</p>
          ${
            isLiveSong
              ? `<button
                  class="btn-listen-on"
                  data-action="open-listen-modal"
                  data-query="${escapeHtml(`${nowPlaying.artist} ${nowPlaying.title}`.trim())}"
                  data-label="${escapeHtml(nowPlaying.title)}"
                  aria-label="Open track in a music app"
                >
                  ${ICONS.external}
                  <span>Listen on</span>
                </button>`
              : ''
          }
        </div>

        <div class="poster-fineprint">
          <div class="fineprint-cell">
            <span class="fineprint-label">Stream</span>
            <span class="fineprint-val">${escapeHtml(metaParts.join(' · '))}</span>
          </div>
          <div class="fineprint-cell">
            <span class="fineprint-label">Tags</span>
            <span class="fineprint-val">${escapeHtml(tagsLine)}</span>
          </div>
        </div>
      </div>

      <div class="transport-bar" role="region" aria-label="Playback controls">
        <button
          class="btn-transport btn-transport--primary"
          data-action="toggle-play"
          aria-label="${isPlaying ? 'Pause' : 'Play'}"
          ${!station ? 'disabled' : ''}
        >
          ${isPlaying ? ICONS.pause : ICONS.play}
          <span>${isPlaying ? 'Pause' : 'Play'}</span>
        </button>

        ${
          player.status === 'dead-air'
            ? `<button class="btn-transport" data-action="retry-play" aria-label="Retry stream">
                ${ICONS.retry}
                <span>Retry</span>
              </button>`
            : `<button class="btn-transport btn-transport--icon" data-action="prev-station" aria-label="Previous station" ${!station ? 'disabled' : ''}>
                ${ICONS.prev}
              </button>
              <button class="btn-transport btn-transport--icon" data-action="next-station" aria-label="Next station" ${!station ? 'disabled' : ''}>
                ${ICONS.next}
              </button>`
        }

        <button
          class="btn-transport btn-transport--icon ${isFavourite ? 'is-active' : ''}"
          data-action="toggle-fav"
          aria-label="${isFavourite ? 'Remove from favourites' : 'Save to favourites'}"
          aria-pressed="${isFavourite ? 'true' : 'false'}"
          ${!station ? 'disabled' : ''}
        >
          ${isFavourite ? ICONS.heartFilled : ICONS.heart}
        </button>

        <button
          class="btn-transport btn-transport--icon"
          data-action="share-station"
          aria-label="Copy station link or share now playing"
          ${!station ? 'disabled' : ''}
        >
          ${ICONS.share}
        </button>

        <div class="volume-block">
          <button class="btn-icon-bare" data-action="toggle-mute" aria-label="${player.muted ? 'Unmute' : 'Mute'}">
            ${player.muted || player.volume === 0 ? ICONS.mute : ICONS.volume}
          </button>
          <input
            type="range"
            class="volume-slider"
            data-action="set-volume"
            min="0"
            max="1"
            step="0.02"
            value="${player.muted ? 0 : player.volume}"
            aria-label="Volume"
          />
        </div>
      </div>
    </section>
  `;
}

export function renderListenModal(listenModal) {
  if (!listenModal) return '';
  const q = encodeURIComponent(listenModal.query || '');
  return `
    <div class="modal-backdrop" data-action="close-listen-modal" role="dialog" aria-modal="true" aria-label="Open track in music service">
      <div class="modal-card">
        <div class="modal-header">
          <div>
            <div class="modal-kicker">Listen on</div>
            <h3 class="modal-title">${escapeHtml(listenModal.label || listenModal.query)}</h3>
          </div>
          <button class="btn-icon-bare" data-action="close-listen-modal" aria-label="Close">
            ${ICONS.close}
          </button>
        </div>
        <div class="modal-service-list">
          <a class="modal-service-btn" href="https://open.spotify.com/search/${q}" target="_blank" rel="noopener noreferrer" data-action="close-listen-modal">
            <span>Spotify</span>
            ${ICONS.external}
          </a>
          <a class="modal-service-btn" href="https://music.youtube.com/search?q=${q}" target="_blank" rel="noopener noreferrer" data-action="close-listen-modal">
            <span>YouTube Music</span>
            ${ICONS.external}
          </a>
          <a class="modal-service-btn" href="https://music.apple.com/search?term=${q}" target="_blank" rel="noopener noreferrer" data-action="close-listen-modal">
            <span>Apple Music</span>
            ${ICONS.external}
          </a>
        </div>
      </div>
    </div>
  `;
}

export function exportShareCardPng({ headline, subline, stationName, metaLine, accentHex }) {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 1080, 1350);
  ctx.fillStyle = accentHex || CONFIG.palette.defaultInk;
  ctx.fillRect(36, 36, 1008, 1278);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 14;
  ctx.strokeRect(64, 64, 952, 1222);

  ctx.fillStyle = '#000000';
  ctx.font = '700 32px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('SQUELCH — ON AIR', 100, 134);
  ctx.fillRect(64, 162, 952, 10);

  const text = (headline || 'ON AIR').toUpperCase();
  ctx.font = '400 132px "Anton", "Noto Sans Devanagari", Impact, sans-serif';
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';
  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (ctx.measureText(test).width > 860 && current) {
      lines.push(current);
      current = w;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);

  const startY = 440;
  const lineH = 145;
  lines.slice(0, 4).forEach((line, idx) => {
    const y = startY + idx * lineH;
    ctx.fillStyle = '#000000';
    for (let d = 14; d >= 1; d--) {
      ctx.fillText(line, 100 + d, y + d);
    }
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(line, 100, y);
  });

  ctx.fillStyle = '#000000';
  ctx.fillRect(64, 1040, 952, 10);
  ctx.font = '700 42px "IBM Plex Sans", "Noto Sans Devanagari", Arial, sans-serif';
  ctx.fillText((subline || '').slice(0, 42), 100, 1114);
  ctx.font = '600 28px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText(`${stationName || ''}  ·  ${metaLine || ''}`.slice(0, 62), 100, 1178);
  ctx.fillText('Radio • Ads Not Included', 100, 1236);

  return canvas.toDataURL('image/png');
}
