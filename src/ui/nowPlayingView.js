/**
 * Now Playing Poster View — Swiss International Style + 1970s Two-Ink Gig Poster.
 * Supports 5 broadcast states ('song' | 'show' | 'ad' | 'talk' | 'live').
 */

import { CONFIG } from '../config.js';
import { ICONS } from './icons.js';
import { sanitizeDeepLinkUrl } from '../api/artwork.js';
import { getStationInitials, hasNonLatinScript, looksLikeUnhandledMetadata, toDisplayCase } from '../utils/textClean.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RAW_ATTR_GUARD = /\b[a-zA-Z_]{2,24}\s*=\s*["'][^"']*["']/;

export function renderNowPlayingPoster(state) {
  const {
    player,
    nowPlaying,
    stationThumb,
    isFavourite,
    offline,
    stationOverride = 'auto',
    lyrics = null,
  } = state;
  const station = player.station;

  let headline = CONFIG.copy.idleHeadline;
  let subline = CONFIG.copy.idleSubline;
  let badge = 'Standby';
  let imageUrl = stationThumb || '';
  let isLiveSong = false;
  let isRepeat = false;
  let canFlagMeta = false;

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
    const isPlayingNow = player.status === 'playing';
    if (nowPlaying.reason === 'worker-unreachable') {
      headline = station.name;
      subline = 'Metadata service unreachable.';
      badge = isPlayingNow ? 'On air' : 'Paused';
    } else if (nowPlaying.kind === 'song') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.artist || station.name;
      badge = isPlayingNow ? 'On air — Track' : 'Paused';
      if (nowPlaying.artworkUrl) imageUrl = nowPlaying.artworkUrl;
      isLiveSong = true;
    } else if (nowPlaying.kind === 'show') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.artist || station.name;
      badge = isPlayingNow
        ? /(?:mini|mega)?mix\b/i.test(headline)
          ? 'On air — Mix'
          : 'On air — Show'
        : 'Paused';
      isRepeat = Boolean(nowPlaying.isRepeat);
      canFlagMeta = true;
    } else if (nowPlaying.kind === 'ad') {
      headline = CONFIG.copy.adHeadline;
      subline = CONFIG.copy.adSubline;
      badge = isPlayingNow ? 'On air — Ad' : 'Paused';
      canFlagMeta = true;
    } else if (nowPlaying.kind === 'talk') {
      headline = CONFIG.copy.talkHeadline;
      const safeTalkNote =
        nowPlaying.title && nowPlaying.title.length <= 60 && !/[=<>]|https?:/i.test(nowPlaying.title)
          ? ` (${nowPlaying.title})`
          : '';
      subline = `${CONFIG.copy.talkSubline}${safeTalkNote}`;
      badge = isPlayingNow ? 'On air — Talk' : 'Paused';
      canFlagMeta = true;
    } else if (nowPlaying.kind === 'live') {
      headline = nowPlaying.title || station.name;
      subline = nowPlaying.title ? station.name : CONFIG.copy.liveSubline;
      badge = isPlayingNow ? 'On air' : 'Paused';
      canFlagMeta = true;
    } else {
      headline = station.name;
      subline = CONFIG.copy.noMetaSubline;
      badge = isPlayingNow ? 'On air' : 'Paused';
      canFlagMeta = true;
    }
  } else {
    headline = station.name;
    subline = player.status === 'playing' ? 'Reading stream metadata...' : 'Paused — press Play to resume.';
    badge = player.status === 'playing' ? 'On air' : 'Paused';
  }

  // Hard UI guardrail: never let raw key="value" or unhandled metadata render as a giant poster headline
  const isUnhandledSongHeadline =
    isLiveSong &&
    station &&
    nowPlaying?.stationuuid === station.stationuuid &&
    nowPlaying.kind === 'song' &&
    looksLikeUnhandledMetadata(headline);
  if (RAW_ATTR_GUARD.test(headline) || isUnhandledSongHeadline) {
    headline = station?.name || CONFIG.copy.idleHeadline;
    subline = CONFIG.copy.liveSubline;
    isLiveSong = false;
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

  const tagsLine = station?.tags?.length ? station.tags.slice(0, 4).join(' / ') : 'Ads not included';
  const monogramInitials = getStationInitials(station?.name || 'FM');

  const artHtml = imageUrl
    ? `<img class="poster-art" src="${escapeHtml(imageUrl)}" alt="${escapeHtml(headline)}" data-monogram="${escapeHtml(monogramInitials)}" onerror="window.__signalSwapPosterMonogram(this)" onload="if(this.naturalWidth<16||this.naturalHeight<16)window.__signalSwapPosterMonogram(this)" />`
    : station
      ? `<div class="poster-monogram" aria-hidden="true"><span>${escapeHtml(monogramInitials)}</span></div>`
      : `<div class="poster-art-empty" aria-hidden="true"><span>FM</span></div>`;

  const hasActiveSong =
    !offline &&
    Boolean(station) &&
    player.status !== 'dead-air' &&
    nowPlaying?.stationuuid === station.stationuuid &&
    nowPlaying?.kind === 'song' &&
    Boolean(nowPlaying?.title) &&
    !RAW_ATTR_GUARD.test(nowPlaying.title) &&
    !looksLikeUnhandledMetadata(nowPlaying.title);
  const lyricsOpen = Boolean((isLiveSong || hasActiveSong) && lyrics?.open);
  const lyricsHeadline = isLiveSong ? headline : nowPlaying?.title || headline;
  const lyricsSubline = isLiveSong ? subline : nowPlaying?.artist || station?.name || subline;
  const lyricsImageUrl = isLiveSong ? imageUrl : nowPlaying?.artworkUrl || imageUrl;
  const lyricsStatus = lyrics?.status || 'idle';
  const lyricsSource = lyrics?.source || '';
  const lyricsStanzas = lyrics?.text
    ? String(lyrics.text)
        .split(/\n{2,}/)
        .map((block) => block.trim())
        .filter(Boolean)
        .map((block) => {
          const linesHtml = block
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => `<span class="lyrics-line">${escapeHtml(line)}</span>`)
            .join('');
          return `<p class="lyrics-stanza">${linesHtml}</p>`;
        })
        .join('')
    : '';
  const miniArtHtml = lyricsImageUrl
    ? `<img class="lyrics-mini-art" src="${escapeHtml(lyricsImageUrl)}" alt="" aria-hidden="true" />`
    : '';
  const lyricsBgHtml = lyricsImageUrl
    ? `<img class="lyrics-bg-art" src="${escapeHtml(lyricsImageUrl)}" alt="" aria-hidden="true" /><div class="lyrics-bg-halftone" aria-hidden="true"></div>`
    : `<div class="lyrics-bg-halftone" aria-hidden="true"></div>`;

  const lyricsOverlayHtml = lyricsOpen
    ? `
      <div class="poster-lyrics-overlay" role="region" aria-label="Track lyrics">
        ${lyricsBgHtml}
        <div class="lyrics-header">
          <div class="lyrics-header-meta">
            ${miniArtHtml}
            <div class="lyrics-mini-copy">
              <span class="lyrics-track-title">${escapeHtml(lyricsHeadline)}</span>
              <span class="lyrics-track-artist">${escapeHtml(lyricsSubline)}</span>
            </div>
          </div>
          <button type="button" class="lyrics-close-btn" data-action="close-lyrics" aria-label="Close lyrics">
            ${ICONS.close}
          </button>
        </div>
        <div class="poster-lyrics-body" tabindex="0">
          ${
            lyricsStatus === 'loading'
              ? `<div class="lyrics-state"><span class="lyrics-state-title">Finding lyrics…</span><span class="lyrics-state-sub">Matching the current track.</span><div class="lyrics-loading-bar" aria-hidden="true"></div></div>`
              : lyricsStatus === 'instrumental'
                ? `<div class="lyrics-state"><span class="lyrics-state-title">Instrumental</span><span class="lyrics-state-sub">No vocal lyrics for this track.</span></div>`
                : lyricsStatus === 'ready' && lyricsStanzas
                  ? `<div class="lyrics-text">${lyricsStanzas}</div>${lyricsSource ? `<div class="lyrics-colophon"><span>Lyrics via ${escapeHtml(lyricsSource)}</span></div>` : ''}`
                  : lyricsStatus === 'error'
                    ? `<div class="lyrics-state"><span class="lyrics-state-title">Lyrics unavailable</span><span class="lyrics-state-sub">Could not reach lyrics service right now.</span><button type="button" class="btn-listen-on lyrics-retry-btn" data-action="retry-lyrics">${ICONS.retry}<span>Retry</span></button></div>`
                    : `<div class="lyrics-state"><span class="lyrics-state-title">No lyrics on file</span><span class="lyrics-state-sub">This track may be instrumental or not yet indexed.</span></div>`
          }
        </div>
        <div class="lyrics-dock">
          <div class="lyrics-dock-group">
            <button type="button" class="lyrics-dock-btn" data-action="prev-station" aria-label="Previous station">${ICONS.prev}</button>
            <button type="button" class="lyrics-dock-btn lyrics-dock-btn--primary" data-action="toggle-play" aria-label="${isPlaying ? 'Pause' : 'Play'}">
              ${isPlaying ? ICONS.pause : ICONS.play}
            </button>
            <button type="button" class="lyrics-dock-btn" data-action="next-station" aria-label="Next station">${ICONS.next}</button>
          </div>
          <button type="button" class="lyrics-dock-btn ${isFavourite ? 'is-active' : ''}" data-action="toggle-fav" aria-label="${isFavourite ? 'Remove from Saved' : 'Save station'}" aria-pressed="${isFavourite ? 'true' : 'false'}">${isFavourite ? ICONS.heartFilled : ICONS.heart}</button>
        </div>
      </div>`
    : '';

  return `
    <section class="poster-stage" aria-label="Now Playing">
      <div class="poster-top-strip">
        <div class="poster-badge-group">
          <span class="poster-badge ${player.status === 'playing' ? 'is-live' : ''}">${escapeHtml(badge)}</span>
          ${isRepeat ? `<span class="poster-sleep-pill">Repeat</span>` : ''}
          ${station && stationOverride !== 'auto' ? `<button type="button" class="poster-override-pill" data-action="open-override-modal" aria-label="Change manual override">Manual: ${escapeHtml(stationOverride.charAt(0).toUpperCase() + stationOverride.slice(1))}</button>` : ''}
        </div>
        <span class="poster-strip-right">
          ${sleepRemainingMin !== null ? `<span class="poster-sleep-pill">${player.sleepFading ? 'Fading' : `Sleep ${sleepRemainingMin}m`}</span>${sleepRemainingMin <= 1 || player.sleepFading ? `<button class="sleep-extend-btn" data-action="extend-sleep" aria-label="Extend sleep timer by 15 minutes">+15 min</button>` : ''}` : ''}
          ${station ? escapeHtml(station.name) : 'SQUELCH'}
        </span>
      </div>

      <div class="poster-frame ${lyricsOpen ? 'is-lyrics-open' : ''}">
        <div class="poster-art-wrap">
          ${artHtml}
          <div class="poster-halftone" aria-hidden="true"></div>
        </div>

        <div class="poster-headline-overlay">
          <h1 class="poster-title ${sizeClass} ${scriptClass}" data-text="${escapeHtml(headline)}">${escapeHtml(headline)}</h1>
        </div>

        ${lyricsOverlayHtml}
      </div>

      <div class="poster-colophon">
        <div class="poster-artist-row">
          <p class="poster-artist">${escapeHtml(subline)}</p>
          ${
            isLiveSong
              ? `<div class="poster-actions">
                  <button
                    type="button"
                    class="btn-listen-on btn-lyrics ${lyricsOpen ? 'is-active' : ''}"
                    data-action="toggle-lyrics"
                    aria-pressed="${lyricsOpen ? 'true' : 'false'}"
                    aria-label="${lyricsOpen ? 'Hide lyrics' : 'Show lyrics'}"
                  >
                    ${ICONS.lyrics}
                    <span>Lyrics</span>
                  </button>
                  <button
                    class="btn-listen-on"
                    data-action="open-listen-modal"
                    data-source="now-playing"
                    data-query="${escapeHtml(toDisplayCase(`${nowPlaying.artist} ${nowPlaying.title}`.trim()))}"
                    data-label="${escapeHtml(toDisplayCase(nowPlaying.title))}"
                    aria-label="Open track in a music app"
                  >
                    ${ICONS.external}
                    <span>Listen on</span>
                  </button>
                </div>`
              : canFlagMeta
                ? `<button type="button" class="btn-listen-on btn-flag-meta" data-action="open-override-modal" aria-label="Flag or override classification" title="Flag or override classification">${ICONS.flag}<span>Flag</span></button>`
                : ''
          }
        </div>

        <div class="poster-fineprint">
          <div class="fineprint-cell">
            <span class="fineprint-label">Stream</span>
            <span class="fineprint-val">${escapeHtml(metaParts.join(' / '))}</span>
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
          aria-label="${isFavourite ? 'Remove from Saved' : 'Save station'}"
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

export function buildListenLinks(listenModal) {
  const displayQuery = toDisplayCase(listenModal?.query || '');
  const q = encodeURIComponent(displayQuery);
  const rawLinks = listenModal?.links && typeof listenModal.links === 'object' ? listenModal.links : {};

  const spotifyDirect = sanitizeDeepLinkUrl(rawLinks.spotify, 'spotify');
  const ytDirect = sanitizeDeepLinkUrl(rawLinks.youtubeMusic, 'youtubeMusic');
  const appleDirect = sanitizeDeepLinkUrl(rawLinks.appleMusic, 'appleMusic');

  return {
    spotify: {
      url: spotifyDirect || `https://open.spotify.com/search/${q}/tracks`,
      direct: Boolean(spotifyDirect),
    },
    youtubeMusic: {
      url: ytDirect || `https://music.youtube.com/search?q=${q}`,
      direct: Boolean(ytDirect),
    },
    appleMusic: {
      url: appleDirect || `https://music.apple.com/search?term=${q}`,
      direct: Boolean(appleDirect),
    },
  };
}

export function renderListenModal(listenModal) {
  if (!listenModal) return '';
  const displayLabel = toDisplayCase(listenModal.label || listenModal.query);
  const links = buildListenLinks(listenModal);
  const services = [
    { name: 'Spotify', ...links.spotify },
    { name: 'YouTube Music', ...links.youtubeMusic },
    { name: 'Apple Music', ...links.appleMusic },
  ];

  return `
    <div class="modal-backdrop" data-action="close-listen-modal" role="dialog" aria-modal="true" aria-labelledby="listen-modal-title">
      <div class="modal-card">
        <div class="modal-header">
          <div>
            <div class="modal-kicker">Listen on</div>
            <h3 id="listen-modal-title" class="modal-title">${escapeHtml(displayLabel)}</h3>
          </div>
          <button class="btn-icon-bare" data-action="close-listen-modal" aria-label="Close">
            ${ICONS.close}
          </button>
        </div>
        <div class="modal-service-list">
          ${services
            .map(
              (svc) => `
          <a class="modal-service-btn" href="${escapeHtml(svc.url)}" target="_blank" rel="noopener noreferrer" data-action="close-listen-modal">
            <span>${escapeHtml(svc.name)}</span>
            ${ICONS.external}
          </a>`,
            )
            .join('')}
        </div>
      </div>
    </div>
  `;
}

export function renderSquelchHelpModal(open) {
  if (!open) return '';
  return `
    <div class="modal-backdrop" data-action="close-squelch-help" role="dialog" aria-modal="true" aria-labelledby="squelch-help-title">
      <div class="modal-card">
        <div class="modal-header">
          <div>
            <div class="modal-kicker">Ad break guard</div>
            <h3 id="squelch-help-title" class="modal-title">True Squelch</h3>
          </div>
          <button class="btn-icon-bare" data-action="close-squelch-help" aria-label="Close">
            ${ICONS.close}
          </button>
        </div>
        <div class="squelch-help-body">
          <dl class="squelch-help-list">
            <div>
              <dt>Off</dt>
              <dd>Plays ads normally without interrupting.</dd>
            </div>
            <div>
              <dt>Mute</dt>
              <dd>Automatically mutes audio when an ad break is detected and unmutes when music returns.</dd>
            </div>
            <div>
              <dt>Hop</dt>
              <dd>Automatically skips to the next station when an ad break is detected.</dd>
            </div>
          </dl>
          <p class="squelch-help-note">Relies on stream metadata, so a few seconds of an ad may play before detection triggers.</p>
        </div>
      </div>
    </div>
  `;
}

export function renderOverrideModal({ open = false, station = null, nowPlaying = null, currentOverride = 'auto' } = {}) {
  if (!open || !station) return '';
  const modes = [
    { id: 'auto', label: 'Auto' },
    { id: 'song', label: 'Track' },
    { id: 'show', label: 'Show' },
    { id: 'talk', label: 'Talk' },
    { id: 'ad', label: 'Ad' },
  ];
  return `
    <div class="modal-backdrop" data-action="close-override-modal" role="dialog" aria-modal="true" aria-labelledby="override-modal-title">
      <div class="modal-card">
        <div class="modal-header">
          <div>
            <div class="modal-kicker">Fix classification</div>
            <h3 id="override-modal-title" class="modal-title">${escapeHtml(station.name)}</h3>
          </div>
          <button class="btn-icon-bare" data-action="close-override-modal" aria-label="Close">
            ${ICONS.close}
          </button>
        </div>
        <div class="squelch-help-body">
          <p class="squelch-help-note">Override how this station is classified on your device.</p>
          <div class="override-mode-grid">
            ${modes.map((m) => `<button type="button" class="chip-btn ${currentOverride === m.id ? 'is-active' : ''}" data-action="set-station-override" data-override="${m.id}">${m.label}</button>`).join('')}
          </div>
          ${nowPlaying?.raw ? `<div class="override-raw-box">${escapeHtml(nowPlaying.raw.slice(0, 220))}</div>` : ''}
          <div class="override-footer-row">
            <span>Detected: ${escapeHtml(nowPlaying?.kind || 'none')} / ${escapeHtml(nowPlaying?.reason || 'n/a')}</span>
            <button type="button" class="btn-outline" data-action="copy-flag-report">Copy report</button>
          </div>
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
  ctx.fillText(`${stationName || ''}  /  ${metaLine || ''}`.slice(0, 62), 100, 1178);
  ctx.fillText('Ads not included', 100, 1236);

  return canvas.toDataURL('image/png');
}
