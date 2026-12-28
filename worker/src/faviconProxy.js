/**
 * High-resolution station logo extractor.
 * Reads up to 64 KiB of a station homepage HTML and extracts apple-touch-icon,
 * og:image, twitter:image, or largest <link rel="icon">.
 */

import { fetchWithValidatedRedirects, validateTargetUrl } from './security.js';

const MAX_HTML_BYTES = 64 * 1024;

async function readHeadHtml(res) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (total < MAX_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

function resolveCandidate(href, baseUrl) {
  if (!href) return null;
  try {
    const resolved = new URL(href.trim(), baseUrl);
    const check = validateTargetUrl(resolved.href);
    return check.ok ? resolved.href : null;
  } catch {
    return null;
  }
}

export function extractBestIconFromHtml(html, baseUrl) {
  if (!html) return null;

  // Priority 1: apple-touch-icon (typically 180x180+)
  const appleMatch =
    html.match(/<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'][^"']*apple-touch-icon[^"']*["']/i);
  if (appleMatch) {
    const url = resolveCandidate(appleMatch[1], baseUrl);
    if (url) return { iconUrl: url, kind: 'apple-touch-icon' };
  }

  // Priority 2: og:image (high-res social share card)
  const ogMatch =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (ogMatch) {
    const url = resolveCandidate(ogMatch[1], baseUrl);
    if (url) return { iconUrl: url, kind: 'og:image' };
  }

  // Priority 3: standard <link rel="icon">
  const iconMatch =
    html.match(/<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'][^"']*icon[^"']*["']/i);
  if (iconMatch) {
    const url = resolveCandidate(iconMatch[1], baseUrl);
    if (url) return { iconUrl: url, kind: 'icon' };
  }

  return null;
}

export async function fetchStationIcon(homepageUrl, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const hopRes = await fetchWithValidatedRedirects(
      homepageUrl,
      {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': 'SquelchRadio/1.0 (https://github.com/codyandersan)',
          Accept: 'text/html,application/xhtml+xml',
        },
      },
      { allowedSchemes: ['http:', 'https:'] },
    );
    if (!hopRes.ok) return { iconUrl: null };
    const res = hopRes.response;
    if (!res.ok) {
      res.body?.cancel?.();
      return { iconUrl: null };
    }
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
      res.body?.cancel?.();
      controller.abort();
      return { iconUrl: null };
    }

    const html = await readHeadHtml(res);
    controller.abort();

    const found = extractBestIconFromHtml(html, hopRes.finalUrl || homepageUrl);
    return found || { iconUrl: null };
  } catch {
    return { iconUrl: null };
  } finally {
    clearTimeout(timer);
  }
}
