/**
 * Secondary Views: Saved Stations (export/import), Recently Played, Session Track Log,
 * Daily Listening Stats, and Prod-Ready Tools (AI Classifier + Status, Sleep Timer, Data Saver, Shortcuts).
 */

import { ICONS } from './icons.js';
import { upgradeThumbnailUrl } from '../api/artwork.js';
import { getAiCacheCount } from '../api/aiClassifier.js';
import { getDiagSummary } from '../utils/diagnostics.js';
import { formatDisplayStationName, getStationInitials, toDisplayCase } from '../utils/textClean.js';
import { computeWeeklyReceipt, renderPressingReceiptCard } from './pressingReceipt.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMiniStationList(list, activeUuid, dataSaver, emptyText, { editing = false } = {}) {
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
          const displayName = formatDisplayStationName(s.name);
          const thumbHtml = externalThumb
            ? `<img class="station-thumb" src="${escapeHtml(externalThumb)}" alt="" loading="lazy" data-monogram="${escapeHtml(initials)}" onerror="window.__signalSwapThumbMonogram(this)" onload="if(this.naturalWidth<16||this.naturalHeight<16)window.__signalSwapThumbMonogram(this)" />`
            : `<span class="thumb-monogram" aria-hidden="true">${escapeHtml(initials)}</span>`;
          if (editing) {
            return `
              <li class="station-row station-row--editing${isCurrent ? ' is-current' : ''}">
                <button type="button" class="station-remove-index" data-action="remove-fav" data-uuid="${escapeHtml(s.stationuuid)}" aria-label="Remove ${escapeHtml(displayName)} from Saved" title="Remove from Saved">${ICONS.close}</button>
                <button class="station-row-btn station-row-btn--editing" data-action="play-station" data-uuid="${escapeHtml(s.stationuuid)}" aria-current="${isCurrent ? 'true' : 'false'}">
                  <span class="station-info">
                    <span class="station-name">${escapeHtml(displayName)}</span>
                    <span class="station-meta">${escapeHtml([s.countrycode || 'Intl', s.codec, s.bitrate ? `${s.bitrate}k` : null].filter(Boolean).join(' / '))}</span>
                  </span>
                  <span class="station-thumb-box">
                    ${thumbHtml}
                  </span>
                </button>
              </li>
            `;
          }
          return `
            <li class="station-row${isCurrent ? ' is-current' : ''}">
              <button class="station-row-btn" data-action="play-station" data-uuid="${escapeHtml(s.stationuuid)}" aria-current="${isCurrent ? 'true' : 'false'}">
                <span class="station-index">${String(i + 1).padStart(2, '0')}</span>
                <span class="station-info">
                  <span class="station-name">${escapeHtml(displayName)}</span>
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
  const { favourites, recent, player, dataSaver, editingSaved = false } = state;
  const activeUuid = player.station?.stationuuid || '';
  const isEditing = Boolean(editingSaved && favourites.length > 0);

  return `
    <div class="subview-panel">
      <div class="subview-header">
        <h2>Saved (${favourites.length})</h2>
        ${
          favourites.length
            ? `<button type="button" class="btn-outline ${isEditing ? 'is-active' : ''}" data-action="toggle-edit-saved" aria-pressed="${isEditing ? 'true' : 'false'}">${isEditing ? 'Done' : 'Edit'}</button>`
            : ''
        }
      </div>

      <details class="library-tools-drawer" ${state.libraryToolsOpen ? 'open' : ''}>
        <summary class="drawer-summary">
          <span>Import, export &amp; custom URL</span>
        </summary>
        <div class="library-tools-body">
          <form class="custom-stream-form" data-action="add-custom-stream">
            <input type="url" name="streamUrl" class="custom-stream-input" placeholder="Paste stream URL (.mp3, .aac, .m3u8)..." required />
            <input type="text" name="streamName" class="custom-stream-input custom-stream-input--name" placeholder="Name (optional)" />
            <button type="submit" class="btn-solid">Add</button>
          </form>
          <div class="library-io-strip" role="group" aria-label="Import and export saved stations">
            <button class="btn-outline" data-action="export-favs" title="Export saved stations as JSON" aria-label="Export saved stations as JSON">${ICONS.download}<span>JSON</span></button>
            <button class="btn-outline" data-action="export-m3u" title="Download M3U playlist for VLC or mpv" aria-label="Download M3U playlist">${ICONS.download}<span>M3U</span></button>
            <button type="button" class="btn-outline" data-action="trigger-import-favs" title="Import stations from JSON, M3U, or PLS" aria-label="Import playlist file">
              ${ICONS.upload}<span>Import</span>
            </button>
          </div>
        </div>
      </details>

      ${renderMiniStationList(favourites, activeUuid, dataSaver, 'No saved stations yet. Tap the heart on any station.', { editing: isEditing })}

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
    .map((item, idx) => {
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
            data-source="history"
            data-history-index="${idx}"
            data-query="${escapeHtml(toDisplayCase(query))}"
            data-label="${escapeHtml(toDisplayCase(item.title))}"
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
  const receipt = computeWeeklyReceipt({ songHistory, stats, favourites: state.favourites || [] });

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

      <div class="subview-header subview-header--spaced">
        <h2>Weekly pressing</h2>
      </div>
      ${renderPressingReceiptCard(receipt)}
    </div>
  `;
}

export function renderSettingsView(state) {
  const { dataSaver, player, aiEnabled, aiProvider, aiStatus } = state;
  const sleepActive = Boolean(player.sleepEndsAt);
  const cacheCount = getAiCacheCount();
  const diag = getDiagSummary();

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

  const diagSummary = !statusChecked ? 'Checking...' : !aiStatus.reachable ? 'Offline' : (cfReady || geminiReady) ? `Ready (${cacheCount} cached)` : `${cacheCount} cached`;

  const lb = state.listenbrainz || {};
  const queueLen = state.listenbrainzQueueCount || 0;
  const scrobbleOn = Boolean(lb.enabled ?? true);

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

        <details class="tools-diag-drawer" ${state.toolsDiagOpen ? 'open' : ''}>
          <summary class="drawer-summary drawer-summary--card"><span>Diagnostics &amp; cache</span><span class="drawer-summary-meta">${escapeHtml(diagSummary)}</span></summary>
          <div class="tools-diag-body">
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
                  <span class="api-model-name">${escapeHtml(aiStatus?.gemini?.model || 'gemini-flash-lite-latest')}</span>
                </div>
                <span class="status-pill ${geminiReady ? 'is-ok' : ''}">${escapeHtml(geminiLabel)}</span>
              </div>
            </div>

            <div class="settings-row">
              <button class="btn-outline" data-action="refresh-ai-status">Check APIs</button>
              <button class="btn-outline" data-action="clear-ai-cache" ${cacheCount === 0 ? 'disabled' : ''}>Clear cache (${cacheCount})</button>
            </div>

            <div class="api-status-list" aria-label="Local diagnostics summary">
              <div class="api-status-row">
                <div>
                  <strong>Local diagnostics</strong>
                  <span class="api-model-name">${escapeHtml(`${diag.total} events · ${diag.overrideCount} overrides · ${diag.deadAirCount} dead-air${diag.lastTtfaMs != null ? ` · TTFA ${Math.round(diag.lastTtfaMs)} ms` : ''}`)}</span>
                </div>
                <span class="status-pill">${escapeHtml(`${diag.total}/300`)}</span>
              </div>
            </div>

            <div class="settings-row">
              <button class="btn-outline" data-action="export-diag">Export</button>
              <button class="btn-outline" data-action="clear-diag" ${diag.total === 0 ? 'disabled' : ''}>Clear</button>
            </div>
          </div>
        </details>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>ListenBrainz</h2>
        <span class="status-pill ${lb.token ? 'is-ok' : ''}">${lb.token ? `${escapeHtml(String(lb.scrobbleCount || 0))} scrobbled` : 'Not connected'}</span>
      </div>
      <div class="settings-card">
        ${
          !lb.token
            ? `
          <p class="fineprint-note">Free MusicBrainz scrobbling. Get your token from <a href="https://listenbrainz.org/settings/" target="_blank" rel="noopener noreferrer">listenbrainz.org/settings</a>.</p>
          <form class="custom-stream-form" data-action="listenbrainz-connect">
            <input type="password" name="lbToken" class="custom-stream-input" placeholder="Paste ListenBrainz user token..." autocomplete="off" required />
            <button type="submit" class="btn-solid">Connect</button>
          </form>
        `
            : `
          <div class="settings-toggle-row">
            <div>
              <strong>Scrobble to @${escapeHtml(lb.username || 'user')}</strong>
              <p class="fineprint-note">${lb.lastScrobbled ? `Last: ${escapeHtml(lb.lastScrobbled)}` : 'Verified songs played ≥30s.'}${queueLen ? ` (${escapeHtml(String(queueLen))} queued)` : ''}</p>
            </div>
            <button type="button" class="btn-outline ${scrobbleOn ? 'is-active' : ''}" data-action="toggle-listenbrainz-scrobble" aria-pressed="${scrobbleOn ? 'true' : 'false'}">${scrobbleOn ? 'On' : 'Off'}</button>
          </div>
          <div class="settings-row">
            <button type="button" class="btn-outline" data-action="listenbrainz-disconnect">Disconnect</button>
          </div>
        `
        }
      </div>

      <div class="subview-header subview-header--spaced">
        <div class="subview-title-group">
          <h2>True Squelch (Ad breaks)</h2>
          <button type="button" class="btn-help-q" data-action="open-squelch-help" aria-label="What does True Squelch do?">?</button>
        </div>
      </div>
      <div class="settings-card">
        <div class="preset-strip preset-strip--inline">
          ${['off', 'mute', 'hop']
            .map(
              (mode) =>
                `<button class="chip-btn ${state.squelchMode === mode ? 'is-active' : ''}" data-action="set-squelch-mode" data-mode="${mode}">${mode.charAt(0).toUpperCase() + mode.slice(1)}</button>`,
            )
            .join('')}
        </div>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Sleep timer</h2>
        ${sleepActive ? `<button class="btn-outline" data-action="set-sleep" data-mins="0">Cancel</button>` : ''}
      </div>
      <div class="settings-card">
        <div class="preset-strip preset-strip--inline">
          ${[15, 30, 45, 60]
            .map(
              (m) =>
                `<button class="chip-btn ${sleepActive && player.sleepMinutes === m ? 'is-active' : ''}" data-action="set-sleep" data-mins="${m}">${m} min</button>`,
            )
            .join('')}
        </div>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Data saver</h2>
        <button class="btn-outline ${dataSaver ? 'is-active' : ''}" data-action="toggle-data-saver" aria-pressed="${dataSaver ? 'true' : 'false'}">${dataSaver ? 'On' : 'Off'}</button>
      </div>
      <div class="settings-card">
        <p class="fineprint-note">Prefers ≤96 kbps streams, skips cover art &amp; AI lookups, uses monogram tiles.</p>
      </div>

      <div class="subview-header subview-header--spaced">
        <h2>Poster studio</h2>
      </div>
      <div class="settings-card">
        <p class="fineprint-note">Exports a two-ink poster PNG with album art when available.</p>
        <div class="settings-row">
          <button type="button" class="btn-outline" data-action="export-poster-format" data-format="story">9:16 Story</button>
          <button type="button" class="btn-outline" data-action="export-poster-format" data-format="square">1:1 LP</button>
          <button type="button" class="btn-outline" data-action="export-poster-format" data-format="desktop">16:9 Desktop</button>
          <button type="button" class="btn-outline" data-action="copy-badge-md" ${!player.station || !/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i.test(player.station.stationuuid || '') ? 'disabled' : ''}>Copy live badge</button>
        </div>
      </div>

      <div class="desktop-only">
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
      </div>

      <footer class="tools-colophon">
        <span>Built with ${ICONS.heartSmall} by <a href="https://github.com/codyandersan" target="_blank" rel="noopener noreferrer">@codyandersan</a></span>
        <span>Directory powered by <a href="https://www.radio-browser.info/" target="_blank" rel="noopener noreferrer">Radio Browser</a></span>
      </footer>
    </div>
  `;
}
