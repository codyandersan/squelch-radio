/**
 * Security & anti-open-proxy guards for the Signal Radio Cloudflare Worker.
 * Restricts origins, URL schemes, ports, and blocks private/internal IPs (SSRF).
 */

const BLOCKED_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 111, 135, 137, 138, 139, 143, 445,
  465, 587, 993, 995, 1433, 1521, 2049, 3306, 3389, 5432, 5900,
  6379, 8086, 9200, 11211, 27017,
]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

/**
 * Parse comma-separated ALLOWED_ORIGINS env var.
 */
export function isOriginAllowed(origin, env) {
  if (!origin) return false;
  const raw = (env && env.ALLOWED_ORIGINS) || '';
  const allowed = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (allowed.includes('*')) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  return allowed.includes(normalized);
}

export function buildCorsHeaders(origin, env) {
  const headers = new Headers();
  if (origin && isOriginAllowed(origin, env)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type');
  headers.set('Access-Control-Expose-Headers', 'Content-Type, Content-Length, Accept-Ranges, Content-Range');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

/**
 * Check whether an IPv4 dotted-quad string falls in private, loopback, link-local,
 * CGNAT, or reserved ranges.
 */
function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Check whether a hostname is a blocked IP literal (IPv4, numeric/hex IP, IPv6 private/loopback).
 */
function isPrivateOrBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }

  // Block bare numeric/octal/hex IPv4 obfuscations (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true;

  // Standard IPv4 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return isPrivateIPv4(host);
  }

  // IPv6 literal
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (host.startsWith('::ffff:')) {
      const tail = host.slice(7);
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return isPrivateIPv4(tail);
      return true;
    }
    // Unique local (fc00::/7 -> fc.. or fd..) and link-local (fe80::/10 -> fe8..feb)
    if (/^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
  }

  // Require at least one dot for public hostnames
  if (!host.includes('.')) return true;

  return false;
}

/**
 * Validate a target URL for proxying.
 * @param {string} rawUrl
 * @param {{ allowedSchemes?: string[] }} options
 * @returns {{ ok: boolean, url?: URL, error?: string }}
 */
export function validateTargetUrl(rawUrl, { allowedSchemes = ['http:', 'https:'] } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, error: 'Missing url parameter' };
  }
  if (rawUrl.length > 2048) {
    return { ok: false, error: 'URL exceeds maximum length' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }

  if (!allowedSchemes.includes(parsed.protocol)) {
    return { ok: false, error: `Scheme ${parsed.protocol} is not allowed` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials are not allowed' };
  }

  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;

  if (!Number.isInteger(port) || port < 1 || port > 65535 || BLOCKED_PORTS.has(port)) {
    return { ok: false, error: `Port ${port} is not allowed` };
  }

  if (isPrivateOrBlockedHost(parsed.hostname)) {
    return { ok: false, error: 'Private or internal hosts are blocked' };
  }

  return { ok: true, url: parsed };
}

/**
 * Perform fetch() with manual redirect hopping so every Location hop is
 * re-validated against SSRF rules (prevents open-proxy 302 -> loopback bypasses).
 */
export async function fetchWithValidatedRedirects(
  targetUrl,
  fetchInit = {},
  { allowedSchemes = ['http:', 'https:'], maxRedirects = 5 } = {},
) {
  const initialCheck = validateTargetUrl(targetUrl, { allowedSchemes });
  if (!initialCheck.ok) {
    return { ok: false, status: 400, error: initialCheck.error };
  }

  let currentUrl = initialCheck.url;
  let upstream = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    upstream = await fetch(currentUrl.href, {
      ...fetchInit,
      redirect: 'manual',
    });

    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      upstream.body?.cancel?.();
      if (hop === maxRedirects) {
        return { ok: false, status: 502, error: 'Too many redirects' };
      }
      const location = upstream.headers.get('Location');
      if (!location) {
        return { ok: false, status: 502, error: 'Redirect missing Location header' };
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl.href).href;
      } catch {
        return { ok: false, status: 502, error: 'Invalid redirect URL' };
      }
      const nextCheck = validateTargetUrl(nextUrl, { allowedSchemes });
      if (!nextCheck.ok) {
        return { ok: false, status: 400, error: `Blocked redirect: ${nextCheck.error}` };
      }
      currentUrl = nextCheck.url;
      continue;
    }

    return { ok: true, response: upstream, finalUrl: currentUrl.href };
  }

  return { ok: false, status: 502, error: 'Too many redirects' };
}
