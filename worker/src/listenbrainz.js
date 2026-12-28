/**
 * Zero-secret ListenBrainz (MusicBrainz) integration helper.
 * Each user supplies their own free ListenBrainz user token from:
 *   https://listenbrainz.org/settings/
 */

const LISTENBRAINZ_API_BASE = 'https://api.listenbrainz.org/1';
const USER_AGENT = 'SquelchRadio/1.0 (https://github.com/codyandersan)';
const VALID_LISTEN_TYPES = new Set(['playing_now', 'single', 'import']);
const MAX_PAYLOAD_ITEMS = 50;

export async function validateListenBrainzToken(token, timeoutMs = 6000) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    return { ok: false, valid: false, status: 400, error: 'Missing token' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${LISTENBRAINZ_API_BASE}/validate-token`, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Authorization: `Token ${cleanToken}`,
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
    });

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (res.ok && data?.valid === true && data?.user_name) {
      return { ok: true, valid: true, username: String(data.user_name) };
    }

    const status = res.ok ? 401 : res.status;
    const error =
      data?.error ||
      data?.message ||
      (res.ok ? 'Invalid ListenBrainz token' : `ListenBrainz HTTP ${res.status}`);
    return { ok: false, valid: false, status, error };
  } catch (err) {
    return {
      ok: false,
      valid: false,
      status: 502,
      error: err?.name === 'AbortError' ? 'ListenBrainz request timed out' : 'ListenBrainz unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

function isValidListenObject(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const meta = item.track_metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const artist = typeof meta.artist_name === 'string' ? meta.artist_name.trim() : '';
  const track = typeof meta.track_name === 'string' ? meta.track_name.trim() : '';
  return Boolean(artist && track);
}

export async function submitListenBrainzListens({ token, listenType, payload }, timeoutMs = 8000) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    return { ok: false, invalidToken: false, status: 400, error: 'Missing token' };
  }

  if (!VALID_LISTEN_TYPES.has(listenType)) {
    return {
      ok: false,
      invalidToken: false,
      status: 400,
      error: 'Invalid listenType (expected playing_now, single, or import)',
    };
  }

  if (!Array.isArray(payload) || payload.length < 1 || payload.length > MAX_PAYLOAD_ITEMS) {
    return {
      ok: false,
      invalidToken: false,
      status: 400,
      error: `Payload must be an array of 1 to ${MAX_PAYLOAD_ITEMS} listens`,
    };
  }

  if (!payload.every(isValidListenObject)) {
    return {
      ok: false,
      invalidToken: false,
      status: 400,
      error: 'Each listen requires track_metadata with artist_name and track_name',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${LISTENBRAINZ_API_BASE}/submit-listens`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Token ${cleanToken}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        listen_type: listenType,
        payload,
      }),
    });

    if (res.ok) {
      return { ok: true };
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    return {
      ok: false,
      invalidToken: res.status === 401 || res.status === 403,
      status: res.status,
      error: data?.error || data?.message || `ListenBrainz HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      invalidToken: false,
      status: 502,
      error: err?.name === 'AbortError' ? 'ListenBrainz request timed out' : 'ListenBrainz unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}
