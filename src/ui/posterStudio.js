/**
 * Collector Poster Studio — Multi-format Swiss / 1970s Two-Ink Gig Poster PNG Generator.
 * Generates zero-radius, flat-ink collector posters for Story (9:16), LP Sleeve (1:1),
 * and Desktop Wallpaper (16:9).
 */

import { CONFIG } from '../config.js';

const FORMAT_CONFIG = {
  story: {
    width: 1080,
    height: 1920,
    outerPad: 36,
    innerPad: 64,
    borderWidth: 14,
    ruleHeight: 10,
    headerHeight: 112,
    footerHeight: 280,
    contentPadX: 44,
    maxLines: 5,
    baseHeadlineSize: 152,
    minHeadlineSize: 78,
    shadowDepth: 14,
    halftoneStep: 20,
    halftoneRadius: 2.4,
    sublineSize: 44,
    metaSize: 28,
    headerBrandSize: 36,
    badgeSize: 24,
    dialHeight: 34,
  },
  square: {
    width: 1080,
    height: 1080,
    outerPad: 32,
    innerPad: 56,
    borderWidth: 12,
    ruleHeight: 9,
    headerHeight: 92,
    footerHeight: 224,
    contentPadX: 40,
    maxLines: 4,
    baseHeadlineSize: 132,
    minHeadlineSize: 68,
    shadowDepth: 12,
    halftoneStep: 18,
    halftoneRadius: 2.2,
    sublineSize: 38,
    metaSize: 24,
    headerBrandSize: 32,
    badgeSize: 22,
    dialHeight: 28,
  },
  desktop: {
    width: 1920,
    height: 1080,
    outerPad: 32,
    innerPad: 56,
    borderWidth: 12,
    ruleHeight: 9,
    headerHeight: 92,
    footerHeight: 212,
    contentPadX: 56,
    maxLines: 3,
    baseHeadlineSize: 156,
    minHeadlineSize: 76,
    shadowDepth: 14,
    halftoneStep: 22,
    halftoneRadius: 2.4,
    sublineSize: 42,
    metaSize: 26,
    headerBrandSize: 34,
    badgeSize: 22,
    dialHeight: 30,
  },
};

function formatTimestamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function buildHalftonePattern(ctx, step, radius) {
  const tile = document.createElement('canvas');
  tile.width = step;
  tile.height = step;
  const tctx = tile.getContext('2d');
  tctx.fillStyle = 'rgba(0,0,0,0.14)';
  tctx.beginPath();
  tctx.arc(step / 2, step / 2, radius, 0, Math.PI * 2);
  tctx.fill();
  return ctx.createPattern(tile, 'repeat');
}

function wrapTextLines(ctx, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = '';

  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function fitHeadline(ctx, rawText, maxWidth, maxHeight, cfg) {
  const text = (rawText || 'ON AIR').toUpperCase().trim();
  const lengthBoost = text.length > 48 ? 0.72 : text.length > 28 ? 0.86 : 1;
  let size = Math.round(cfg.baseHeadlineSize * lengthBoost);
  size = Math.max(cfg.minHeadlineSize, size);

  while (size >= cfg.minHeadlineSize) {
    ctx.font = `400 ${size}px "Anton", "Noto Sans Devanagari", Impact, sans-serif`;
    const lines = wrapTextLines(ctx, text, maxWidth);
    const lineHeight = Math.round(size * 1.07);
    const totalHeight = lines.length * lineHeight;
    const widest = Math.max(...lines.map((line) => ctx.measureText(line).width));
    if (lines.length <= cfg.maxLines && totalHeight <= maxHeight && widest <= maxWidth) {
      return { size, lineHeight, lines };
    }
    size -= 6;
  }

  ctx.font = `400 ${cfg.minHeadlineSize}px "Anton", "Noto Sans Devanagari", Impact, sans-serif`;
  const rawLines = wrapTextLines(ctx, text, maxWidth);
  const lines =
    rawLines.length > cfg.maxLines
      ? rawLines
          .slice(0, cfg.maxLines - 1)
          .concat(rawLines.slice(cfg.maxLines - 1).join(' '))
          .map((line) => truncateToWidth(ctx, line, maxWidth))
      : rawLines.map((line) => truncateToWidth(ctx, line, maxWidth));
  const lineHeight = Math.round(cfg.minHeadlineSize * 1.07);
  return { size: cfg.minHeadlineSize, lineHeight, lines };
}

function truncateToWidth(ctx, text, maxWidth) {
  const str = String(text || '').trim();
  if (!str) return '';
  if (ctx.measureText(str).width <= maxWidth) return str;
  let out = str;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function drawDialTicks(ctx, x, y, width, height) {
  const majorEvery = 5;
  const tickCount = Math.max(24, Math.floor(width / 18));
  const step = width / tickCount;
  ctx.fillStyle = '#000000';

  for (let i = 0; i <= tickCount; i++) {
    const tx = Math.round(x + i * step);
    const isMajor = i % majorEvery === 0;
    const tickH = isMajor ? height : Math.round(height * 0.48);
    const tickW = isMajor ? 3 : 2;
    ctx.fillRect(tx, y + (height - tickH), tickW, tickH);
  }
}

function parseHexRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? clean.split('').map((ch) => ch + ch).join('')
      : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    return { r: 0x46, g: 0xab, b: 0xa0 };
  }
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

function loadCorsImage(url, timeoutMs = 3500) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    img.onload = () => finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
    img.onerror = () => finish(null);
    img.src = cleanUrl;
  });
}

function renderDuotoneArtworkCanvas(img, targetW, targetH, accentHex) {
  const off = document.createElement('canvas');
  off.width = targetW;
  off.height = targetH;
  const octx = off.getContext('2d');
  if (!octx) return null;

  const srcW = img.naturalWidth;
  const srcH = img.naturalHeight;
  if (!srcW || !srcH) return null;

  // Center-crop (object-fit: cover)
  const srcAspect = srcW / srcH;
  const dstAspect = targetW / targetH;
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;

  if (srcAspect > dstAspect) {
    sw = srcH * dstAspect;
    sx = (srcW - sw) / 2;
  } else {
    sh = srcW / dstAspect;
    sy = (srcH - sh) / 2;
  }

  octx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);

  let imageData;
  try {
    imageData = octx.getImageData(0, 0, targetW, targetH);
  } catch {
    // CORS SecurityError — fall back gracefully to solid accent field
    return null;
  }

  const accent = parseHexRgb(accentHex);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const lum = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
    const t = Math.min(1, Math.max(0, lum * 1.28 - 0.14));
    data[i] = Math.round(accent.r * t);
    data[i + 1] = Math.round(accent.g * t);
    data[i + 2] = Math.round(accent.b * t);
  }

  octx.putImageData(imageData, 0, 0);
  return off;
}

export async function exportCollectorPosterPng({
  format = 'story',
  headline = '',
  subline = '',
  stationName = '',
  metaLine = '',
  accentHex = '',
  artworkUrl = '',
} = {}) {
  const cfg = FORMAT_CONFIG[format] || FORMAT_CONFIG.story;
  const { width, height, outerPad, innerPad, borderWidth, ruleHeight } = cfg;
  const innerW = width - innerPad * 2;
  const innerH = height - innerPad * 2;
  const contentX = innerPad + cfg.contentPadX;
  const contentW = innerW - cfg.contentPadX * 2;
  const ink = accentHex || CONFIG.palette.defaultInk;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // 1. Full-bleed dark border frame & accent field
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = ink;
  ctx.fillRect(outerPad, outerPad, width - outerPad * 2, height - outerPad * 2);

  // 2. Halftone dot grid pattern across accent field
  const pattern = buildHalftonePattern(ctx, cfg.halftoneStep, cfg.halftoneRadius);
  if (pattern) {
    ctx.fillStyle = pattern;
    ctx.fillRect(outerPad, outerPad, width - outerPad * 2, height - outerPad * 2);
  }

  // 3. Crisp Swiss inner border
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = borderWidth;
  ctx.strokeRect(innerPad, innerPad, innerW, innerH);

  // 4. Top Swiss header bar
  const headerTop = innerPad;
  const headerRuleY = headerTop + cfg.headerHeight;
  const headerMidY = headerTop + cfg.headerHeight / 2;

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#000000';
  ctx.font = `700 ${cfg.headerBrandSize}px "IBM Plex Sans", Arial, sans-serif`;
  const brandText = 'SQUELCH';
  ctx.fillText(brandText, contentX, headerMidY + 1);
  const brandWidth = ctx.measureText(brandText).width;

  // ON AIR badge
  const badgeX = contentX + brandWidth + 24;
  ctx.font = `700 ${cfg.badgeSize}px "IBM Plex Sans", Arial, sans-serif`;
  const badgeLabel = 'ON AIR';
  const badgeTextW = ctx.measureText(badgeLabel).width;
  const badgePadX = 16;
  const badgeH = cfg.badgeSize + 20;
  const badgeW = badgeTextW + badgePadX * 2;
  const badgeY = Math.round(headerMidY - badgeH / 2);

  ctx.fillStyle = '#000000';
  ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
  ctx.fillStyle = '#F5F5F5';
  ctx.fillText(badgeLabel, badgeX + badgePadX, headerMidY + 1);

  // Live timestamp on right
  ctx.textAlign = 'right';
  ctx.fillStyle = '#000000';
  ctx.font = `600 ${cfg.metaSize}px "IBM Plex Sans", Arial, sans-serif`;
  ctx.fillText(formatTimestamp(), innerPad + innerW - cfg.contentPadX, headerMidY + 1);

  // Header divider rule
  ctx.fillStyle = '#000000';
  ctx.fillRect(innerPad, headerRuleY, innerW, ruleHeight);

  // 5. Center zone: Optional duotone artwork + Headline
  const footerRuleY = innerPad + innerH - cfg.footerHeight;
  const bodyTop = headerRuleY + ruleHeight;
  const bodyBottom = footerRuleY;
  const bodyH = bodyBottom - bodyTop;

  if (artworkUrl) {
    const artworkImg = await loadCorsImage(artworkUrl);
    if (artworkImg) {
      const duotoneCanvas = renderDuotoneArtworkCanvas(artworkImg, innerW, bodyH, ink);
      if (duotoneCanvas) {
        ctx.drawImage(duotoneCanvas, innerPad, bodyTop, innerW, bodyH);
        if (pattern) {
          ctx.save();
          ctx.globalAlpha = 0.72;
          ctx.fillStyle = pattern;
          ctx.fillRect(innerPad, bodyTop, innerW, bodyH);
          ctx.restore();
        }
        // Re-stroke inner border cleanly over the artwork edges
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = borderWidth;
        ctx.strokeRect(innerPad, innerPad, innerW, innerH);
        ctx.fillStyle = '#000000';
        ctx.fillRect(innerPad, headerRuleY, innerW, ruleHeight);
      }
    }
  }

  const headlineAreaTop = bodyTop + 36;
  const headlineMaxH = bodyH - 72;
  const headlineMaxW = contentW - cfg.shadowDepth;

  const { size, lineHeight, lines } = fitHeadline(ctx, headline, headlineMaxW, headlineMaxH, cfg);
  const totalTextH = lines.length * lineHeight;
  const startBaselineY =
    headlineAreaTop + Math.max(0, Math.round((headlineMaxH - totalTextH) / 2)) + Math.round(size * 0.84);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `400 ${size}px "Anton", "Noto Sans Devanagari", Impact, sans-serif`;

  lines.forEach((line, idx) => {
    const y = startBaselineY + idx * lineHeight;
    ctx.fillStyle = '#000000';
    for (let d = cfg.shadowDepth; d >= 1; d--) {
      ctx.fillText(line, contentX + d, y + d);
    }
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(line, contentX, y);
  });

  // 6. Bottom colophon bar
  ctx.fillStyle = '#000000';
  ctx.fillRect(innerPad, footerRuleY, innerW, ruleHeight);

  const colophonTop = footerRuleY + ruleHeight;
  const colophonTextX = contentX;
  const domainText = 'squelch.prakhartri.me';

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  // Subline (Artist / tagline)
  const subY = colophonTop + (format === 'story' ? 68 : 54);
  ctx.fillStyle = '#000000';
  ctx.font = `700 ${cfg.sublineSize}px "IBM Plex Sans", "Noto Sans Devanagari", Arial, sans-serif`;
  ctx.fillText(truncateToWidth(ctx, subline || stationName || 'SQUELCH', contentW), colophonTextX, subY);

  // Station + Meta line
  const metaY = subY + (format === 'story' ? 54 : 44);
  ctx.font = `600 ${cfg.metaSize}px "IBM Plex Sans", "Noto Sans Devanagari", Arial, sans-serif`;
  const combinedMeta = [stationName, metaLine].filter(Boolean).join('  /  ');
  ctx.fillText(truncateToWidth(ctx, combinedMeta || 'LIVE RADIO', contentW), colophonTextX, metaY);

  // Dial ticks + domain URL row
  const dialBottomY = innerPad + innerH - 30;
  const dialTopY = dialBottomY - cfg.dialHeight;
  ctx.font = `700 ${Math.max(20, cfg.metaSize - 2)}px "IBM Plex Sans", Arial, sans-serif`;
  const domainW = ctx.measureText(domainText).width;
  const ticksW = Math.max(180, contentW - domainW - 36);

  drawDialTicks(ctx, colophonTextX, dialTopY, ticksW, cfg.dialHeight);

  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#000000';
  ctx.fillText(domainText, innerPad + innerW - cfg.contentPadX, dialBottomY + 2);

  return canvas.toDataURL('image/png');
}
