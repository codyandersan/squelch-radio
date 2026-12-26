/**
 * Weekly Pressing Receipt — Swiss Thermal Receipt / 7-inch Inner-Sleeve Summary.
 * Computes the last-7-days listening ledger, renders an escaped HTML receipt card,
 * and exports a crisp 1080 × 1350 PNG pressing receipt.
 */

import { CONFIG } from '../config.js';
import { formatDisplayStationName } from '../utils/textClean.js';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hashString(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function truncateToWidth(ctx, text, maxWidth) {
  const str = String(text ?? '').trim();
  if (!str) return '';
  if (ctx.measureText(str).width <= maxWidth) return str;
  let out = str;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

/**
 * Return the ISO-8601 week key for a date, e.g. '2026-W52'.
 */
export function getIsoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Compute a weekly pressing receipt from songHistory, daily stats, and saved favourites.
 */
export function computeWeeklyReceipt({ songHistory = [], stats = {}, favourites = [] } = {}) {
  const now = Date.now();
  const cutoff = now - WEEK_MS;
  const weekKey = getIsoWeekKey(new Date(now));

  // Filter songHistory to last 7 days
  const recentTracks = Array.isArray(songHistory)
    ? songHistory.filter((item) => {
        const ts = Number(item?.ts);
        return Number.isFinite(ts) && ts >= cutoff && ts <= now + DAY_MS;
      })
    : [];

  // Sum listening minutes across the last 7 calendar days
  let totalMins = 0;
  for (let i = 0; i < 7; i++) {
    const dayKey = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
    totalMins += Math.max(0, Number(stats?.[dayKey]) || 0);
  }
  totalMins = Math.round(totalMins);
  const totalHours = Number((totalMins / 60).toFixed(1));

  // Unique tracks count (artist::title lowercased)
  const uniqueSet = new Set();
  const stationCounts = new Map();

  for (const item of recentTracks) {
    const artist = String(item?.artist || '').trim().toLowerCase();
    const title = String(item?.title || '').trim().toLowerCase();
    if (artist || title) {
      uniqueSet.add(`${artist}::${title}`);
    }

    const rawName = String(item?.stationName || '').trim();
    if (rawName) {
      const displayName = formatDisplayStationName(rawName) || rawName;
      stationCounts.set(displayName, (stationCounts.get(displayName) || 0) + 1);
    }
  }

  const topStations = Array.from(stationCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 5);

  const tracksCount = recentTracks.length;
  const uniqueTracks = uniqueSet.size;
  const savedCount = Array.isArray(favourites) ? favourites.length : 0;

  const editionHash = hashString(`${weekKey}|${tracksCount}|${totalMins}`);
  const editionNum = String((editionHash % 999) + 1).padStart(3, '0');
  const edition = `NO. ${editionNum} / ${weekKey}`;

  return {
    weekKey,
    edition,
    totalMins,
    totalHours,
    tracksCount,
    uniqueTracks,
    topStations,
    recentTracks: recentTracks.slice(0, 12),
    savedCount,
  };
}

/**
 * Render a hard-edged Swiss thermal-receipt / 7-inch inner-sleeve card as an HTML string.
 */
export function renderPressingReceiptCard(receipt) {
  const r = receipt || computeWeeklyReceipt();
  const stations = Array.isArray(r.topStations) ? r.topStations : [];
  const totalHoursStr = Number(r.totalHours || 0).toFixed(1);

  const stationsHtml = stations.length
    ? `<ol class="receipt-stations">
        ${stations
          .map(
            (st, idx) => `
          <li class="receipt-station-row">
            <span class="receipt-station-rank">${String(idx + 1).padStart(2, '0')}</span>
            <span class="receipt-station-name">${escapeHtml(st.name)}</span>
            <span class="receipt-station-count">${escapeHtml(st.count)} ${st.count === 1 ? 'TRK' : 'TRKS'}</span>
          </li>`,
          )
          .join('')}
      </ol>`
    : `<p class="empty-note">No tracks logged in the last 7 days.</p>`;

  return `
    <article class="pressing-receipt" aria-label="Weekly pressing receipt ${escapeHtml(r.weekKey)}">
      <header class="receipt-head">
        <div class="receipt-brand-row">
          <span class="receipt-brand">SQUELCH</span>
          <span class="receipt-tag">WEEKLY PRESSING</span>
        </div>
        <div class="receipt-edition">${escapeHtml(r.edition)}</div>
      </header>

      <div class="receipt-rule" aria-hidden="true"></div>

      <dl class="receipt-stats">
        <div class="receipt-stat">
          <dt>AIRTIME</dt>
          <dd>${escapeHtml(totalHoursStr)}H <span class="receipt-stat-sub">(${escapeHtml(r.totalMins)} MIN)</span></dd>
        </div>
        <div class="receipt-stat">
          <dt>TRACKS</dt>
          <dd>${escapeHtml(r.tracksCount)}</dd>
        </div>
        <div class="receipt-stat">
          <dt>UNIQUE</dt>
          <dd>${escapeHtml(r.uniqueTracks)}</dd>
        </div>
        <div class="receipt-stat">
          <dt>SAVED</dt>
          <dd>${escapeHtml(r.savedCount)}</dd>
        </div>
      </dl>

      <div class="receipt-rule receipt-rule--dashed" aria-hidden="true"></div>

      <section class="receipt-section">
        <h3 class="receipt-section-title">TOP STATIONS · 7D</h3>
        ${stationsHtml}
      </section>

      <div class="receipt-rule receipt-rule--dashed" aria-hidden="true"></div>

      <footer class="receipt-foot">
        <span class="receipt-domain">squelch.prakhartri.me</span>
        <button type="button" class="btn-outline" data-action="export-receipt-png">Save receipt PNG</button>
      </footer>
    </article>
  `;
}

function drawDashedRule(ctx, x1, x2, y, dash = 12, gap = 8, lineWidth = 4) {
  ctx.save();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = lineWidth;
  ctx.setLineDash([dash, gap]);
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.restore();
}

function drawBarcode(ctx, x, y, width, height, seed) {
  let state = hashString(String(seed || 'SQUELCH'));
  let cursor = x;
  ctx.fillStyle = '#000000';
  while (cursor < x + width - 4) {
    state = Math.imul(state ^ (state >>> 15), 2246822507) >>> 0;
    const barW = (state % 3) * 2 + 2;
    const gapW = ((state >>> 4) % 3) * 2 + 2;
    if (cursor + barW <= x + width) {
      ctx.fillRect(cursor, y, barW, height);
    }
    cursor += barW + gapW;
  }
}

/**
 * Export a crisp 1080 × 1350 Swiss thermal pressing receipt PNG data URL.
 */
export function exportPressingReceiptPng(receipt, accentHex = '') {
  const r = receipt || computeWeeklyReceipt();
  const ink = accentHex || CONFIG.palette.defaultInk;
  const W = 1080;
  const H = 1350;
  const padX = 84;
  const sheetX = 56;
  const sheetY = 56;
  const sheetW = W - sheetX * 2;
  const sheetH = H - sheetY * 2;
  const contentX = sheetX + padX;
  const contentW = sheetW - padX * 2;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Outer accent ink mat + hard offset black sheet shadow
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = ink;
  ctx.fillRect(24, 24, W - 48, H - 48);

  // Hard 2-ink shadow behind thermal receipt sheet
  ctx.fillStyle = '#000000';
  ctx.fillRect(sheetX + 14, sheetY + 14, sheetW, sheetH);

  // Crisp off-white thermal paper sheet
  ctx.fillStyle = '#F5F5F5';
  ctx.fillRect(sheetX, sheetY, sheetW, sheetH);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 10;
  ctx.strokeRect(sheetX, sheetY, sheetW, sheetH);

  // Accent header strip
  const headerH = 176;
  ctx.fillStyle = '#000000';
  ctx.fillRect(sheetX, sheetY, sheetW, headerH);

  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#F5F5F5';
  ctx.font = '400 92px "Anton", "Noto Sans Devanagari", Impact, sans-serif';
  ctx.fillText('SQUELCH', contentX, sheetY + 34);

  // Right-aligned header subtitle
  ctx.textAlign = 'right';
  ctx.fillStyle = ink;
  ctx.font = '700 26px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('WEEKLY PRESSING RECEIPT', sheetX + sheetW - padX, sheetY + 52);
  ctx.fillStyle = '#F5F5F5';
  ctx.font = '600 24px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('7-INCH INNER SLEEVE LEDGER', sheetX + sheetW - padX, sheetY + 90);

  // Edition stamp band
  const stampY = sheetY + headerH + 34;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#000000';
  ctx.font = '700 24px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('EDITION STAMP', contentX, stampY + 26);

  const badgeText = String(r.edition || `NO. 001 / ${r.weekKey}`);
  ctx.font = '700 28px "IBM Plex Sans", Arial, sans-serif';
  const badgeW = ctx.measureText(badgeText).width + 36;
  const badgeH = 52;
  const badgeX = sheetX + sheetW - padX - badgeW;
  ctx.fillStyle = ink;
  ctx.fillRect(badgeX, stampY, badgeW, badgeH);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 4;
  ctx.strokeRect(badgeX, stampY, badgeW, badgeH);
  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.fillText(badgeText, badgeX + badgeW / 2, stampY + badgeH / 2 + 1);

  // Solid rule below edition
  const rule1Y = stampY + badgeH + 34;
  ctx.fillStyle = '#000000';
  ctx.fillRect(contentX, rule1Y, contentW, 6);

  // 2x2 Stats Grid
  const gridTop = rule1Y + 28;
  const cellW = contentW / 2;
  const rowH = 128;
  const statsCells = [
    { label: 'AIRTIME (7D)', value: `${Number(r.totalHours || 0).toFixed(1)}H`, sub: `${r.totalMins || 0} MIN` },
    { label: 'TRACKS LOGGED', value: String(r.tracksCount || 0), sub: 'LAST 7 DAYS' },
    { label: 'UNIQUE CUTS', value: String(r.uniqueTracks || 0), sub: 'ARTIST / TITLE' },
    { label: 'SAVED STATIONS', value: String(r.savedCount || 0), sub: 'ON DIAL' },
  ];

  statsCells.forEach((cell, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const cx = contentX + col * cellW;
    const cy = gridTop + row * rowH;

    const textX = cx + (col === 1 ? 24 : 0);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#000000';
    ctx.font = '700 20px "IBM Plex Sans", Arial, sans-serif';
    ctx.fillText(cell.label, textX, cy + 6);

    ctx.font = '400 72px "Anton", "Noto Sans Devanagari", Impact, sans-serif';
    ctx.fillText(cell.value, textX, cy + 32);
    const valWidth = ctx.measureText(cell.value).width;

    ctx.font = '600 18px "IBM Plex Sans", Arial, sans-serif';
    ctx.fillStyle = '#333333';
    const subX = textX + valWidth + 14;
    const maxSubW = Math.max(40, cx + cellW - 12 - subX);
    if (subX < cx + cellW - 44) {
      ctx.fillText(truncateToWidth(ctx, cell.sub, maxSubW), subX, cy + 72);
    }
  });

  // Vertical divider between stat columns
  ctx.fillStyle = '#000000';
  ctx.fillRect(contentX + cellW, gridTop, 3, rowH * 2 - 14);
  drawDashedRule(ctx, contentX, contentX + contentW, gridTop + rowH - 8, 8, 6, 2);

  // Dashed divider before Top Stations
  const stationsHeaderY = gridTop + rowH * 2 + 24;
  drawDashedRule(ctx, contentX, contentX + contentW, stationsHeaderY, 12, 8, 4);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#000000';
  ctx.font = '700 26px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('TOP STATIONS · LAST 7 DAYS', contentX, stationsHeaderY + 28);

  const stations = Array.isArray(r.topStations) ? r.topStations.slice(0, 5) : [];
  let rowY = stationsHeaderY + 84;
  const stationRowH = 66;

  if (!stations.length) {
    ctx.font = '600 26px "IBM Plex Sans", Arial, sans-serif';
    ctx.fillStyle = '#444444';
    ctx.fillText('No tracks logged in the last 7 days.', contentX, rowY + 8);
  } else {
    stations.forEach((st, idx) => {
      const rank = String(idx + 1).padStart(2, '0');
      const countLabel = `${st.count} ${st.count === 1 ? 'TRK' : 'TRKS'}`;

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#000000';
      ctx.font = '700 28px "IBM Plex Sans", Arial, sans-serif';
      ctx.fillText(rank, contentX, rowY + 24);

      ctx.font = '700 28px "IBM Plex Sans", "Noto Sans Devanagari", Arial, sans-serif';
      const maxNameW = contentW - 190;
      const nameStr = truncateToWidth(ctx, st.name, maxNameW);
      ctx.fillText(nameStr, contentX + 62, rowY + 24);

      ctx.textAlign = 'right';
      ctx.font = '700 24px "IBM Plex Sans", Arial, sans-serif';
      ctx.fillText(countLabel, contentX + contentW, rowY + 24);

      // Subtle hairline rule under each station row
      if (idx < stations.length - 1) {
        ctx.fillStyle = '#000000';
        ctx.fillRect(contentX, rowY + 52, contentW, 2);
      }
      rowY += stationRowH;
    });
  }

  // Footer dashed rule + barcode + colophon
  const footerRuleY = sheetY + sheetH - 186;
  drawDashedRule(ctx, contentX, contentX + contentW, footerRuleY, 12, 8, 4);

  const barcodeY = footerRuleY + 28;
  drawBarcode(ctx, contentX, barcodeY, 320, 74, `${r.edition}|${r.tracksCount}|${r.totalMins}`);

  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#000000';
  ctx.font = '700 26px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('SQUELCH RADIO', contentX + contentW, barcodeY + 6);
  ctx.font = '600 24px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText('squelch.prakhartri.me', contentX + contentW, barcodeY + 42);

  ctx.textAlign = 'left';
  ctx.font = '600 19px "IBM Plex Sans", Arial, sans-serif';
  ctx.fillText(`ISSUED ${r.weekKey}  ·  ADS NOT INCLUDED`, contentX, barcodeY + 90);

  return canvas.toDataURL('image/png');
}
