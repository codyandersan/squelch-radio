/**
 * Dynamic Two-Ink Color Sampler & Contrast Clamper.
 * - Samples the dominant vibrant ink from song artwork or station logo via <canvas>
 * - Clamps luminance & saturation so the accent always has crisp contrast against
 *   BOTH true black (#000000) and off-white (#F5F5F5)
 * - Falls back to a deterministic curated poster ink if art is muddy, grey, or CORS-blocked
 * - Updates CSS custom properties and the SVG <filter id="signal-duotone"> matrix
 */

import { CONFIG } from '../config.js';

export function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h /= 6;
  }
  return [h, s, l];
}

export function hslToRgb(h, s, l) {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

export function relativeLuminance(r, g, b) {
  const toLinear = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function rgbToHex(r, g, b) {
  return (
    '#' +
    [r, g, b]
      .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

export function hexToRgb(hex) {
  const clean = (hex || '#46ABA0').replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Pick a deterministic strong ink from the curated Swiss/gig poster palette.
 */
export function pickCuratedInk(seed = '') {
  const list = CONFIG.palette.curatedInks;
  if (!seed) return CONFIG.palette.defaultInk;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return list[hash % list.length];
}

/**
 * Clamp an RGB sample so it has punchy saturation and guaranteed contrast
 * against dark ink (#000000 / #111111) while staying distinct from light paper.
 * Returns null if the sample is too grey/muddy.
 */
export function clampInkColor(r, g, b) {
  let [h, s, l] = rgbToHsl(r, g, b);

  // Reject desaturated/greyish colors so we fall back to curated poster inks
  if (s < CONFIG.palette.minSaturation) return null;

  // Boost slightly for print-ink vividness, cap extreme neon
  s = Math.max(0.45, Math.min(0.84, s));

  // Clamp starting lightness before iterating so relative luminance sits comfortably
  // between minLuminance and maxLuminance (guaranteeing strong contrast against dark
  // ink #000000 / #111111 while staying clearly distinct from light paper).
  l = Math.max(0.32, Math.min(0.56, l));
  let [cr, cg, cb] = hslToRgb(h, s, l);
  let lum = relativeLuminance(cr, cg, cb);

  for (let step = 0; step < 12; step++) {
    if (lum < CONFIG.palette.minLuminance) {
      l = Math.min(0.75, l + 0.05);
    } else if (lum > CONFIG.palette.maxLuminance) {
      l = Math.max(0.22, l - 0.05);
    } else {
      break;
    }
    [cr, cg, cb] = hslToRgb(h, s, l);
    lum = relativeLuminance(cr, cg, cb);
  }

  return rgbToHex(cr, cg, cb);
}

/**
 * Sample an image URL via an offscreen canvas and return a contrast-safe poster ink hex.
 */
export async function sampleInkFromImageUrl(imageUrl, seed = '') {
  if (!imageUrl || imageUrl.startsWith('data:image/svg')) {
    return pickCuratedInk(seed);
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    const finishFallback = () => resolve(pickCuratedInk(seed));
    const timeout = setTimeout(finishFallback, 3500);

    img.onload = () => {
      clearTimeout(timeout);
      try {
        const size = 40;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        // Hue-bucket histogram weighted by saturation
        const buckets = Array.from({ length: 12 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 180) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const [h, s, l] = rgbToHsl(r, g, b);
          if (s < 0.25 || l < 0.12 || l > 0.88) continue;

          const idx = Math.min(11, Math.floor(h * 12));
          const w = s * (1 - Math.abs(l - 0.5));
          buckets[idx].weight += w;
          buckets[idx].r += r * w;
          buckets[idx].g += g * w;
          buckets[idx].b += b * w;
        }

        buckets.sort((a, b) => b.weight - a.weight);
        const top = buckets[0];
        if (!top || top.weight < 8) {
          return finishFallback();
        }

        const clamped = clampInkColor(top.r / top.weight, top.g / top.weight, top.b / top.weight);
        resolve(clamped || pickCuratedInk(seed));
      } catch {
        // Canvas tainted by CORS -> fall back cleanly
        finishFallback();
      }
    };

    img.onerror = () => {
      clearTimeout(timeout);
      finishFallback();
    };

    img.src = imageUrl;
  });
}

/**
 * Apply the active accent ink to CSS variables and the SVG duotone filter.
 */
export function applyAccentInk(hex) {
  const safeHex = /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex : CONFIG.palette.defaultInk;
  const [r, g, b] = hexToRgb(safeHex);

  document.documentElement.style.setProperty('--accent', safeHex);
  document.documentElement.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);

  const transfer = document.getElementById('duotone-transfer');
  if (transfer) {
    const rN = (r / 255).toFixed(3);
    const gN = (g / 255).toFixed(3);
    const bN = (b / 255).toFixed(3);
    const funcs = transfer.children;
    if (funcs[0]) funcs[0].setAttribute('tableValues', `0 ${rN}`);
    if (funcs[1]) funcs[1].setAttribute('tableValues', `0 ${gN}`);
    if (funcs[2]) funcs[2].setAttribute('tableValues', `0 ${bN}`);
  }
}
