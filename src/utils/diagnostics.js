/**
 * Privacy-first local diagnostics ring buffer.
 * Stored in localStorage under `signal_diag_log_v1` (max 300 non-PII events).
 * Gracefully no-ops when localStorage is unavailable (e.g. Node unit tests).
 */

const STORAGE_KEY = 'signal_diag_log_v1';
const MAX_EVENTS = 300;
const MAX_STRING_LEN = 240;

const BLOCKED_KEYS_RE = /^(token|lbtoken|email|ip|ipaddress|clientip|query|search|searchquery|q|password|pass|authorization|auth|cookie|set-cookie|secret|apikey|api_key)$/i;

const CONFUSION_KINDS = ['song', 'show', 'talk', 'ad', 'live'];

function getSafeStorage() {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return null;
    return localStorage;
  } catch {
    return null;
  }
}

function sanitizeValue(value, depth = 0) {
  if (depth > 3) return null;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t === 'string') return value.slice(0, MAX_STRING_LEN);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (t === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (BLOCKED_KEYS_RE.test(k)) continue;
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

function readEvents() {
  const storage = getSafeStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeEvents(events) {
  const storage = getSafeStorage();
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(events.slice(-MAX_EVENTS)));
    return true;
  } catch {
    return false;
  }
}

export function recordDiagEvent(type, payload = {}) {
  const storage = getSafeStorage();
  if (!storage) return;
  const eventType = String(type || 'unknown').slice(0, 64);
  const safePayload =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? sanitizeValue(payload, 0)
      : { value: sanitizeValue(payload, 0) };

  const events = readEvents();
  events.push({
    ts: Date.now(),
    type: eventType,
    payload: safePayload,
  });
  writeEvents(events);
}

export function getDiagEvents() {
  return readEvents();
}

function createEmptyConfusionMatrix() {
  const matrix = {};
  for (const predicted of CONFUSION_KINDS) {
    matrix[predicted] = {};
    for (const actual of CONFUSION_KINDS) {
      matrix[predicted][actual] = 0;
    }
  }
  return matrix;
}

export function getDiagSummary() {
  const events = readEvents();
  const counts = {};
  let deadAirCount = 0;
  let squelchActions = 0;
  let overrideCount = 0;
  let flagCount = 0;
  let lastTtfaMs = null;
  const confusionMatrix = createEmptyConfusionMatrix();

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = String(ev.type || 'unknown');
    counts[type] = (counts[type] || 0) + 1;

    if (type === 'dead_air' || type === 'dead-air') {
      deadAirCount += 1;
    } else if (type === 'squelch_action') {
      squelchActions += 1;
    } else if (type === 'override_change') {
      overrideCount += 1;
      const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : ev;
      const predicted = String(p.predictedKind || '').toLowerCase();
      const corrected = String(p.toOverride || '').toLowerCase();
      if (CONFUSION_KINDS.includes(predicted) && CONFUSION_KINDS.includes(corrected)) {
        confusionMatrix[predicted][corrected] += 1;
      }
    } else if (type === 'flag_report') {
      flagCount += 1;
    }

    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : ev;
    if (typeof p.ttfaMs === 'number' && Number.isFinite(p.ttfaMs) && p.ttfaMs >= 0) {
      lastTtfaMs = p.ttfaMs;
    } else if (typeof p.ttfa === 'number' && Number.isFinite(p.ttfa) && p.ttfa >= 0) {
      lastTtfaMs = p.ttfa;
    }
  }

  return {
    total: events.length,
    counts,
    deadAirCount,
    squelchActions,
    overrideCount,
    flagCount,
    lastTtfaMs,
    confusionMatrix,
  };
}

export function exportDiagSnapshot(extra = {}) {
  const safeExtra =
    extra && typeof extra === 'object' && !Array.isArray(extra)
      ? sanitizeValue(extra, 0)
      : {};
  return {
    schema: 'squelch-diag-v1',
    exportedAt: new Date().toISOString(),
    summary: getDiagSummary(),
    meta: safeExtra,
    events: getDiagEvents(),
  };
}

export function clearDiagEvents() {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
