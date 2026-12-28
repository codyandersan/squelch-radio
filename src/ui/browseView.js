/**
 * Directory Browse View + Zero-CLS Analog Dial Scrubber View.
 */

import { ICONS } from './icons.js';
import { upgradeThumbnailUrl } from '../api/artwork.js';
import { formatDisplayStationName, getStationInitials } from '../utils/textClean.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderBrowseView(state) {
  const {
    stations,
    loadingStations,
    stationsError,
    filters,
    facets,
    browseMode,
    player,
    knownTracks,
    dataSaver,
    vibeMode = false,
    vibeNote = '',
    vibeLoading = false,
  } = state;

  const activeUuid = player.station?.stationuuid || '';
  const activeFilterCount = [
    filters.countrycode,
    filters.language,
    filters.tag,
    filters.codec,
    filters.bitrateMin,
  ].filter(Boolean).length;

  const countryOptions = (facets.countries || [])
    .map(
      (c) =>
        `<option value="${escapeHtml(c.code)}" ${filters.countrycode === c.code ? 'selected' : ''}>${escapeHtml(c.code)} — ${escapeHtml(c.name)}</option>`,
    )
    .join('');

  const langOptions = (facets.languages || [])
    .map(
      (l) =>
        `<option value="${escapeHtml(l.name)}" ${filters.language === l.name ? 'selected' : ''}>${escapeHtml(l.name)}</option>`,
    )
    .join('');

  const tagOptions = (facets.tags || [])
    .map(
      (t) =>
        `<option value="${escapeHtml(t.name)}" ${filters.tag === t.name ? 'selected' : ''}>${escapeHtml(t.name)}</option>`,
    )
    .join('');

  const codecOptions = (facets.codecs || [])
    .map(
      (c) =>
        `<option value="${escapeHtml(c.name)}" ${filters.codec === c.name ? 'selected' : ''}>${escapeHtml(c.name)}</option>`,
    )
    .join('');

  const rowsHtml = stations
    .map((s, idx) => {
      const isCurrent = s.stationuuid === activeUuid;
      const trackText = knownTracks[s.stationuuid] || '';
      const externalThumb = dataSaver ? '' : upgradeThumbnailUrl(s.favicon);
      const initials = getStationInitials(s.name);

      const meta = [
        s.countrycode || 'Intl',
        s.codec || 'Audio',
        s.bitrate ? `${s.bitrate}k` : null,
        s.distanceKm != null ? `${s.distanceKm} km` : null,
      ]
        .filter(Boolean)
        .join(' / ');

      const thumbHtml = externalThumb
        ? `<img
            class="station-thumb"
            src="${escapeHtml(externalThumb)}"
            alt=""
            loading="lazy"
            decoding="async"
            data-monogram="${escapeHtml(initials)}"
            onerror="window.__signalSwapThumbMonogram(this)"
            onload="if(this.naturalWidth<16||this.naturalHeight<16)window.__signalSwapThumbMonogram(this)"
          />`
        : `<span class="thumb-monogram" aria-hidden="true">${escapeHtml(initials)}</span>`;

      return `
        <li class="station-row ${isCurrent ? 'is-current' : ''}">
          <button
            class="station-row-btn"
            data-action="play-station"
            data-uuid="${escapeHtml(s.stationuuid)}"
            aria-current="${isCurrent ? 'true' : 'false'}"
          >
            <span class="station-index">${String(idx + 1).padStart(2, '0')}</span>
            <span class="station-info">
              <span class="station-name">${escapeHtml(formatDisplayStationName(s.name))}</span>
              ${
                trackText
                  ? `<span class="station-track">${escapeHtml(trackText)}</span>`
                  : `<span class="station-meta">${escapeHtml(meta)}${s.tags?.length ? ` / ${escapeHtml(s.tags.slice(0, 2).join(', '))}` : ''}</span>`
              }
            </span>
            <span class="station-thumb-box">
              ${thumbHtml}
            </span>
          </button>
        </li>
      `;
    })
    .join('');

  const activeIdx = Math.max(
    0,
    stations.findIndex((s) => s.stationuuid === activeUuid),
  );
  const safeDialIdx = Math.min(Math.max(0, stations.length - 1), state.dialIndex ?? activeIdx);
  const dialStation = stations[safeDialIdx] || stations[0] || null;
  const dialPct = stations.length > 1 ? (safeDialIdx / (stations.length - 1)) * 100 : 0;

  const dialHtml = `
    <div class="dial-panel" aria-label="Analog frequency dial">
      <div class="dial-readout">
        <span id="dial-freq" class="dial-freq">${dialStation ? `${(88.1 + safeDialIdx * 0.5).toFixed(1)} MHz` : '---.- MHz'}</span>
        <span id="dial-meta" class="dial-meta">${dialStation ? `${escapeHtml(dialStation.countrycode || 'Intl')} / ${escapeHtml(dialStation.codec || 'Audio')}${dialStation.bitrate ? ` ${dialStation.bitrate}k` : ''}` : 'No stations'}</span>
      </div>

      <div class="dial-scale-wrap">
        <div class="dial-scale" aria-hidden="true">
          ${Array.from({ length: 25 }, (_, i) => `<span class="dial-tick ${i % 5 === 0 ? 'is-major' : ''}"></span>`).join('')}
        </div>
        <div id="dial-needle" class="dial-needle" style="left:${dialPct}%" aria-hidden="true"></div>
      </div>

      <input
        type="range"
        class="dial-scrubber"
        data-action="scrub-dial"
        min="0"
        max="${Math.max(0, stations.length - 1)}"
        step="0.01"
        value="${safeDialIdx}"
        aria-label="Scrub through stations"
        ${stations.length === 0 ? 'disabled' : ''}
      />

      ${
        dialStation
          ? `<div class="dial-card">
              <div class="dial-card-text">
                <div id="dial-station-name" class="dial-station-name">${escapeHtml(formatDisplayStationName(dialStation.name))}</div>
                <div id="dial-station-tags" class="dial-station-tags">${escapeHtml((dialStation.tags || []).slice(0, 4).join(' / ') || 'Live radio')}</div>
              </div>
              <button id="dial-tune-btn" class="btn-solid dial-tune-btn" data-action="play-station" data-uuid="${escapeHtml(dialStation.stationuuid)}">
                ${ICONS.play}
                <span>Tune</span>
              </button>
            </div>`
          : `<p class="empty-note">Run a search or pick a preset to load stations on the dial.</p>`
      }
    </div>
  `;

  return `
    <div class="browse-panel">
      <form class="search-form" data-action="search-submit" role="search">
        <div class="search-input-wrap">
          ${ICONS.search}
          <input
            type="search"
            id="station-search-input"
            name="q"
            class="search-input"
            placeholder="${vibeMode ? 'Describe a mood (e.g. rainy Tokyo jazz, 192k+)...' : 'Search stations...'}"
            value="${escapeHtml(filters.name)}"
            autocomplete="off"
          />
        </div>
        <button id="search-submit-btn" type="submit" class="btn-solid">${vibeMode ? (vibeLoading ? '...' : 'Match') : 'Go'}</button>
      </form>

      <div class="preset-bar">
        <div class="preset-rail" role="group" aria-label="Quick browse presets">
          <button class="chip-btn ${filters.preset === 'trending' ? 'is-active' : ''}" data-action="set-preset" data-preset="trending">Trending</button>
          <button class="chip-btn ${filters.preset === 'topvote' ? 'is-active' : ''}" data-action="set-preset" data-preset="topvote">Top voted</button>
          <button class="chip-btn ${filters.preset === 'popular' ? 'is-active' : ''}" data-action="set-preset" data-preset="popular">Popular</button>
          <button class="chip-btn ${filters.preset === 'near' ? 'is-active' : ''}" data-action="set-preset" data-preset="near">${ICONS.pin} Near me</button>
          <button id="vibe-toggle-btn" class="chip-btn ${vibeMode ? 'is-active' : ''}" data-action="toggle-vibe-mode" aria-pressed="${vibeMode ? 'true' : 'false'}">Vibe</button>
        </div>
        <div class="preset-mode-slot">
          <button
            class="chip-btn ${browseMode === 'dial' ? 'is-active' : ''}"
            data-action="toggle-browse-mode"
            aria-pressed="${browseMode === 'dial' ? 'true' : 'false'}"
          >
            ${browseMode === 'dial' ? ICONS.list : ICONS.dial}
            <span>${browseMode === 'dial' ? 'List' : 'Dial'}</span>
          </button>
        </div>
      </div>
      <div id="vibe-note-banner" class="vibe-note-banner" ${vibeNote ? '' : 'hidden'}>${escapeHtml(vibeNote)}</div>

      <details class="filter-drawer" ${filters.open ? 'open' : ''}>
        <summary class="filter-summary">
          <span>Filters</span>
          ${activeFilterCount > 0 ? `<span class="filter-count-pill">${activeFilterCount}</span>` : ''}
        </summary>
        <div class="filter-grid">
          <label class="filter-field">
            <span>Country</span>
            <select data-filter="countrycode">
              <option value="">All countries</option>
              ${countryOptions}
            </select>
          </label>
          <label class="filter-field">
            <span>Language</span>
            <select data-filter="language">
              <option value="">All languages</option>
              ${langOptions}
            </select>
          </label>
          <label class="filter-field">
            <span>Tag / Genre</span>
            <select data-filter="tag">
              <option value="">All tags</option>
              ${tagOptions}
            </select>
          </label>
          <label class="filter-field">
            <span>Codec</span>
            <select data-filter="codec">
              <option value="">Any codec</option>
              ${codecOptions}
            </select>
          </label>
          <label class="filter-field">
            <span>Min bitrate</span>
            <select data-filter="bitrateMin">
              <option value="">Any</option>
              <option value="64" ${filters.bitrateMin === '64' ? 'selected' : ''}>64+ kbps</option>
              <option value="128" ${filters.bitrateMin === '128' ? 'selected' : ''}>128+ kbps</option>
              <option value="192" ${filters.bitrateMin === '192' ? 'selected' : ''}>192+ kbps</option>
              <option value="256" ${filters.bitrateMin === '256' ? 'selected' : ''}>256+ kbps</option>
            </select>
          </label>
          <div class="filter-actions">
            <button type="button" class="btn-outline" data-action="clear-filters" ${activeFilterCount === 0 && !filters.name ? 'disabled' : ''}>Reset filters</button>
          </div>
        </div>
      </details>

      ${
        stationsError
          ? `<div class="error-banner-compact" role="alert">
              <span>${escapeHtml(stationsError)}</span>
              <div class="error-banner-actions">
                <button class="btn-outline" data-action="reload-stations">Retry</button>
                <button class="btn-outline" data-action="dismiss-error">✕</button>
              </div>
            </div>`
          : ''
      }

      ${
        loadingStations
          ? `<div class="loading-bar" aria-live="polite">Scanning directory...</div>`
          : browseMode === 'dial'
            ? dialHtml
            : stations.length > 0
              ? `<ol class="station-list" aria-label="Stations">${rowsHtml}</ol>`
              : `<p class="empty-note">Nothing on this frequency. Loosen your filters or try another search.</p>`
      }
    </div>
  `;
}
