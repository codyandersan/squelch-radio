/**
 * Secondary Views: Saved Stations (export/import), Recently Played, Session Track Log,
 * Daily Listening Stats, and Prod-Ready Tools (AI Classifier + Status, Sleep Timer, Data Saver, Shortcuts).
 */

import { ICONS } from './icons.js';
import { upgradeThumbnailUrl } from '../api/artwork.js';
import { getAiCacheCount } from '../api/aiClassifier.js';
import { formatDisplayStationName, getStationInitials } from '../utils/textClean.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMiniStationList(list, activeUuid, dataSaver, emptyText) {
  if (!list.length) {
    return `<p class="empty-note">${escapeHtml(emptyText)}</p>`;
  }
  return `
    <ol class="station-list">
      ${list
        .map((s, i) => {
          const isCurrent = s.stationuuid === activeUuid;
          const externalThumb = dataSaver ? '' : upgradeThumbnailUrl(s.favicon);
          const initials = getStationInitials(s.name);
          const thumbHtml = externalThumb
            ? `<img class="station-thumb" src="${escapeHtml(externalThumb)}" alt="" loading="lazy" data-monogram="${escapeHtml(initials)}" onerror="window.__signalSwapThumbMonogram(this)" onload="if(this.naturalWidth<16||this.naturalHeight<16)window.__signalSwapThumbMonogram(this)" />`
            : `<span class="thumb-monogram" aria-hidden="true">${escapeHtml(initials)}</span>`;
          return `
            <li class="station-row ${isCurrent ? 'is-current' : ''}">
              <button class="station-row-btn" data-action="play-station" data-uuid="${escapeHtml(s.stationuuid)}" aria-current="${isCurrent ? 'true' : 'false'}">
                <span class="station-index">${String(i + 1).padStart(2, '0')}</span>
                <span class="station-info">
                  <span class="station-name">${escapeHtml(formatDisplayStationName(s.name))}</span>
                  <span class="station-meta">${escapeHtml([s.countrycode || 'Intl', s.codec, s.bitrate ? `${s.bitrate}k` : null].filter(Boolean).join(' / '))}</span>
                </span>
                <span class="station-thumb-box">
                  ${thumbHtml}
                </span>
              </button>
            </li>
          `;
        })
        .join('')}
    </ol>
  `;
}

export function renderLibraryView(state) {
  const { favourites, recent, player, dataSaver } = state;
  const activeUuid = player.station?.stationuuid || '';

  return `
    <div class="subview-panel">
      <div class="subview-header">
        <h2>Saved stations (${favourites.length})</h2>
        <div class="subview-actions">
          <button class="btn-outline" data-action="export-favs">Export</button>
          <label class="btn-outline file-upload-btn">
            Import
            <input type="file" accept="application/json,.json" data-action="import-favs" hidden />
          </label>
        </div>
      </div>

      ${renderMiniStationList(favourites, activeUuid, dataSaver, 'No saved stations yet. Tap the heart on any station.')}

      <div class="subview-header subview-header--spaced">
        <h2>Recent (${recent.length})</h2>
        ${recent.length ? `<button class="btn-outline" data-action="clear-recent">Clear</button>` : ''}
      </div>

      ${renderMiniStationList(recent, activeUuid, dataSaver, 'Nothing played yet.')}
    </div>
  `;
}

export function renderHistoryView(state) {
  const { songHistory, stats } = state;

  const historyRows = songHistory
    .map((item) => {
      const query = `${item.artist} ${item.title}`.trim();
      const time = new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return `
        <li class="history-row">
          <div class="history-main">
            <span class="history-time">${escapeHtml(time)}</span>
            <div>
              <div class="history-title">${escapeHtml(item.title)}</div>
              <div class="history-sub">${escapeHtml(item.artist)} / ${escapeHtml(item.stationName)}</div>
            </div>
          </div>
          <button
            class="btn-outline btn-icon-only"
            data-action="open-listen-modal"
            data-query="${escapeHtml(query)}"
            data-label="${escapeHtml(item.title)}"
            aria-label="Listen on"
            title="Listen on"
          >
            ${ICONS.external}
          </button>
        </li>
      `;
    })
    .join('');

  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    days.push({ key, label: key.slice(5), mins: Number(stats[key]) || 0 });
  }
  const maxMins = Math.max(10, ...days.map((d) => d.mins));
  const totalMins = days.reduce((acc, d) => acc + d.mins, 0);

  return `
    <div class="subview-panel">
      <div class="subview-header">
        <h2>Track log (${songHistory.length})</h2>
        ${songHistory.length ? `<button class="btn-outline" data-action="clear-history">Clear</button>` : ''}
      </div>

      ${
        songHistory.length
          ? `<ol class="history-list">${historyRows}</ol>`
          : `<p class="empty-note">Songs detected during this session will appear here.</p>`
      }

      <div class="subview-header subview-header--spaced">
        <h2>Listening stats (14 days / ${totalMins} min)</h2>
      </div>
      <div class="stats-chart" role="img" aria-label="Daily listening minutes for the last 14 days">
        ${days
          .map(
            (d) => `
          <div class="stats-col" title="${d.key}: ${d.mins} min">
            <div class="stats-bar-wrap">
              <div class="stats-bar" style="height:${Math.round((d.mins / maxMins) * 100)}%"></div>
            </div>
            <span class="stats-label">${escapeHtml(d.label.slice(3))}</span>
          </div>
        `,
          )
          .join('')}
      </div>
    </div>
  `;
}

export function renderSettingsView(state) {
  const { dataSaver, player, aiEnabled, aiProvider, aiStatus } = state;
  const sleepActive = Boolean(player.sleepEndsAt);
  const cacheCount = getAiCacheCount();

  const cfReady = Boolean(aiStatus?.reachable && aiStatus?.cloudflare?.configured);
  const geminiReady = Boolean(aiStatus?.reachable && aiStatus?.gemini?.configured);
  const statusChecked = aiStatus !== null;

  const cfLabel = !statusChecked
    ? 'Checking...'
    : !aiStatus.reachable
      ? 'Worker offline'
      : cfReady
        ? 'Ready'
        : 'Unavailable locally';

  const geminiLabel = !statusChecked
    ? 'Checking...'
    : !aiStatus.reachable
      ? 'Worker offline'
      : geminiReady
        ? 'Ready'
        : 'No API key';

  return `
    <div class="subview-panel">
      <div class="subview-header">
        <h2>AI metadata assist</h2>
        <button class="btn-outline ${aiEnabled ? 'is-active' : ''}" data-action="toggle-ai" aria-pressed="${aiEnabled ? 'true' : 'false'}">${aiEnabled ? 'On' : 'Off'}</button>
      </div>
      <div class="settings-card">
        <p class="fineprint-note">Only runs on ambiguous stream titles (cached 7 days on edge + locally so token usage stays minimal).</p>

        <div class="preset-strip preset-strip--inline" role="group" aria-label="AI provider">
          <button class="chip-btn ${aiProvider === 'auto' ? 'is-active' : ''}" data-action="set-ai-provider" data-provider="auto" ${!aiEnabled ? 'disabled' : ''}>Auto</button>
          <button class="chip-btn ${aiProvider === 'cloudflare' ? 'is-active' : ''}" data-action="set-ai-provider" data-provider="cloudflare" ${!aiEnabled ? 'disabled' : ''}>Cloudflare AI</button>
          <button class="chip-btn ${aiProvider === 'gemini' ? 'is-active' : ''}" data-action="set-ai-provider" data-provider="gemini" ${!aiEnabled ? 'disabled' : ''}>Gemini</button>
        </div>

        <div class="api-status-list">
          <div class="api-status-row">
            <div>
              <strong>Cloudflare Workers AI</strong>
              <span class="api-model-name">${escapeHtml(aiStatus?.cloudflare?.model || '@cf/ibm-granite/granite-4.0-h-micro')}</span>
            </div>
            <span class="status-pill ${cfReady ? 'is-ok' : ''}">${escapeHtml(cfLabel)}</span>
          </div>
          <div class="api-status-row">
            <div>
              <strong>Gemini Flash-Lite</strong>
              <span class="api-model-name">${escapeHtml(aiStatus?.gemini?.model || 'gemini-3.5-flash-lite')}</span>
            </div>
            <span class="status-pill ${geminiReady ? 'is-ok' : ''}">${escapeHtml(geminiLabel)}</span>
          </div>
        </div>

        <div class="settings-row">
          <button class="btn-outline" data-action="refresh-ai-status">Check APIs</button>
          <button class="btn-outline" data-action="clear-ai-cache" ${cacheCount === 0 ? 'disabled' : ''}>Clear cache (${cacheCount})</button>
        </div>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Sleep timer</h2>
        ${sleepActive ? `<button class="btn-outline" data-action="set-sleep" data-mins="0">Cancel</button>` : ''}
      </div>
      <div class="preset-strip">
        ${[15, 30, 45, 60]
          .map(
            (m) =>
              `<button class="chip-btn ${sleepActive && player.sleepMinutes === m ? 'is-active' : ''}" data-action="set-sleep" data-mins="${m}">${m} min</button>`,
          )
          .join('')}
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Bandwidth &amp; poster</h2>
      </div>
      <div class="settings-card">
        <div class="settings-toggle-row">
          <div>
            <strong>Data saver</strong>
            <p class="fineprint-note">Prefers ≤96 kbps streams, skips cover art &amp; AI lookups, uses monogram tiles.</p>
          </div>
          <button class="btn-outline ${dataSaver ? 'is-active' : ''}" data-action="toggle-data-saver" aria-pressed="${dataSaver ? 'true' : 'false'}">${dataSaver ? 'On' : 'Off'}</button>
        </div>
        <div class="settings-row">
          <button type="button" class="btn-outline" data-action="export-poster-card">Save poster PNG</button>
        </div>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Keyboard shortcuts</h2>
      </div>
      <dl class="shortcut-list">
        <div><dt>Space</dt><dd>Play / Pause</dd></div>
        <div><dt>M</dt><dd>Mute / Unmute</dd></div>
        <div><dt>[ / ]</dt><dd>Previous / Next station</dd></div>
        <div><dt>F</dt><dd>Save station</dd></div>
        <div><dt>/</dt><dd>Focus search</dd></div>
        <div><dt>D</dt><dd>Toggle dark mode</dd></div>
      </dl>

      <footer class="tools-colophon">
        <span>Built with ${ICONS.heartSmall} by <a href="https://github.com/codyandersan" target="_blank" rel="noopener noreferrer">@codyandersan</a></span>
        <span>Directory powered by <a href="https://www.radio-browser.info/" target="_blank" rel="noopener noreferrer">Radio Browser</a></span>
      </footer>
    </div>
  `;
}
