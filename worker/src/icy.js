/**
 * ICY (Shoutcast / Icecast) single-block metadata reader.
 * Opens the stream with `Icy-MetaData: 1`, reads `icy-metaint`, skips exactly
 * `metaint` audio bytes, reads the 1-byte length indicator (N * 16 bytes),
 * extracts StreamTitle='...', and aborts the connection immediately.
 */

import { fetchWithValidatedRedirects } from './security.js';

const MAX_METAINT = 1024 * 1024; // 1 MiB safety cap so we never download unbounded audio
const MAX_META_BYTES = 4080; // ICY protocol max: 255 * 16

/**
 * Decode a raw ICY metadata byte buffer, handling UTF-8 first and falling back
 * to Windows-1252 / Latin-1 if invalid UTF-8 sequences appear.
 */
export function decodeIcyBytes(bytes) {
  // Trim trailing NUL padding bytes
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const trimmed = bytes.subarray(0, end);

  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(trimmed);
    return utf8;
  } catch {
    return new TextDecoder('windows-1252').decode(trimmed);
  }
}

/**
 * Parse StreamTitle and StreamUrl from an ICY metadata string.
 * Example: StreamTitle='Queen - Tie Your Mother Down';StreamUrl='';
 */
export function parseIcyMetadataString(raw) {
  if (!raw) return { rawTitle: '', streamUrl: '', raw: '' };

  // Match StreamTitle='...' up to ';StreamUrl=, trailing ';, or end of string
  const titleMatch = raw.match(/StreamTitle='([\s\S]*?)'(?=(?:;StreamUrl=|;\s*$|$))/i);
  const urlMatch = raw.match(/StreamUrl='([\s\S]*?)'(?=(?:;\s*$|$))/i);

  const rawTitle = titleMatch ? titleMatch[1].trim() : '';
  const streamUrl = urlMatch ? urlMatch[1].trim() : '';

  return { rawTitle, streamUrl, raw };
}

/**
 * Read exactly one ICY metadata block from a ReadableStream<Uint8Array>.
 * Cancels the reader immediately once the block is read.
 */
export async function readOneIcyBlock(readableStream, metaint) {
  if (!Number.isInteger(metaint) || metaint <= 0 || metaint > MAX_METAINT) {
    throw new Error(`Invalid icy-metaint: ${metaint}`);
  }

  const reader = readableStream.getReader();
  let audioSkipped = 0;
  let metaLength = -1;
  let metaCollected = 0;
  let metaBuffer = null;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || !value) break;

      let offset = 0;

      // Phase 1: skip `metaint` bytes of audio payload
      if (audioSkipped < metaint) {
        const remainingAudio = metaint - audioSkipped;
        if (value.length <= remainingAudio) {
          audioSkipped += value.length;
          continue;
        }
        offset = remainingAudio;
        audioSkipped = metaint;
      }

      // Phase 2: read the 1-byte metadata length indicator (multiplied by 16)
      if (metaLength === -1) {
        if (offset >= value.length) continue;
        metaLength = value[offset] * 16;
        offset += 1;

        if (metaLength === 0) {
          // Valid ICY frame with no title change / empty metadata
          return '';
        }
        if (metaLength > MAX_META_BYTES) {
          throw new Error(`ICY metadata length out of bounds: ${metaLength}`);
        }
        metaBuffer = new Uint8Array(metaLength);
      }

      // Phase 3: collect `metaLength` metadata bytes
      const needed = metaLength - metaCollected;
      const available = value.length - offset;
      const toCopy = Math.min(needed, available);

      if (toCopy > 0) {
        metaBuffer.set(value.subarray(offset, offset + toCopy), metaCollected);
        metaCollected += toCopy;
      }

      if (metaCollected >= metaLength) {
        return decodeIcyBytes(metaBuffer);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams
    }
  }

  return '';
}

/**
 * Fetch ICY metadata from a remote audio stream URL with timeout & abort.
 */
export async function fetchIcyMetadata(targetUrl, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const hopRes = await fetchWithValidatedRedirects(
      targetUrl,
      {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'Icy-MetaData': '1',
          'User-Agent': 'SquelchRadio/1.0 (https://github.com/codyandersan)',
          Accept: '*/*',
        },
      },
      { allowedSchemes: ['http:', 'https:'] },
    );

    if (!hopRes.ok) {
      controller.abort();
      return {
        ok: false,
        status: hopRes.status || 502,
        error: hopRes.error || 'Blocked or unreachable stream',
      };
    }

    const res = hopRes.response;

    if (!res.ok) {
      res.body?.cancel?.();
      controller.abort();
      return {
        ok: false,
        status: res.status,
        error: `Upstream returned HTTP ${res.status}`,
      };
    }

    const stationHeaders = {
      icyName: res.headers.get('icy-name') || '',
      icyDescription: res.headers.get('icy-description') || '',
      icyGenre: res.headers.get('icy-genre') || '',
      icyBr: res.headers.get('icy-br') || '',
      icyUrl: res.headers.get('icy-url') || '',
      contentType: res.headers.get('content-type') || '',
    };

    const metaintHeader = res.headers.get('icy-metaint');
    const metaint = metaintHeader ? parseInt(metaintHeader, 10) : 0;

    if (!metaint || !res.body) {
      controller.abort();
      return {
        ok: true,
        supported: false,
        rawTitle: '',
        raw: '',
        stationHeaders,
      };
    }

    const raw = await readOneIcyBlock(res.body, metaint);
    controller.abort();

    const parsed = parseIcyMetadataString(raw);
    return {
      ok: true,
      supported: true,
      metaint,
      rawTitle: parsed.rawTitle,
      streamUrl: parsed.streamUrl,
      raw: parsed.raw,
      stationHeaders,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'Stream metadata timed out' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}
