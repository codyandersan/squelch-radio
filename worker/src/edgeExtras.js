/**
 * Stateless edge extras for SQUELCH:
 *   1. Direct YouTube Music track lookup (zero-key InnerTube Songs search)
 *   2. AI DJ liner notes generator (Workers AI / Gemini)
 *   3. AI natural-language vibe -> Radio Browser filter matcher
 *   4. Radio Browser station lookup by UUID
 *   5. Live Swiss SVG badge renderer (28px pill for README/blog embeds)
 *   6. Live Swiss 1200x630 gig-poster OG card SVG renderer
 */

import { DEFAULT_CF_MODEL, DEFAULT_GEMINI_MODEL, getAiStatus } from './aiClassify.js';

const UA = 'SquelchRadio/1.0 (https://github.com/codyandersan)';
const DEFAULT_ACCENT = '#46ABA0';
const VALID_BITRATE_MINS = new Set(['', '64', '128', '192', '256']);
const VALID_CODECS = new Set(['', 'mp3', 'aac', 'ogg', 'flac', 'opus']);
const YTM_SONGS_SEARCH_PARAMS = 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV';

function normalizeForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrackDecorations(str) {
  return String(str || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitTrackArtists(str) {
  return String(str || '')
    .split(/\s*(?:,|&|\/|\band\b|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)
    .map(normalizeForMatch)
    .filter((t) => t.length >= 2);
}

export function isStrictTrackMatch(expectedArtist, expectedTitle, matchedArtist, matchedTitle) {
  const expArtist = normalizeForMatch(expectedArtist);
  const expTitle = normalizeForMatch(expectedTitle);
  const candArtist = normalizeForMatch(matchedArtist);
  const candTitle = normalizeForMatch(matchedTitle);
  if (!expArtist || !expTitle || !candArtist || !candTitle) return false;

  const expTitleStripped = normalizeForMatch(stripTrackDecorations(expectedTitle));
  const candTitleStripped = normalizeForMatch(stripTrackDecorations(matchedTitle));
  const titleExact =
    candTitle === expTitle ||
    (expTitleStripped.length >= 2 && candTitleStripped === expTitleStripped);
  if (!titleExact) return false;

  if (candArtist === expArtist) return true;
  const expArtists = splitTrackArtists(expectedArtist);
  const candArtists = splitTrackArtists(matchedArtist);
  if (!expArtists.length || !candArtists.length) return false;

  return expArtists.some((ea) =>
    candArtists.some((ca) => {
      if (ea === ca) return true;
      const shorter = ea.length <= ca.length ? ea : ca;
      const longer = ea.length <= ca.length ? ca : ea;
      if (shorter.length < 4) return false;
      const shortWords = shorter.split(/\s+/).filter(Boolean);
      const longWordSet = new Set(longer.split(/\s+/).filter(Boolean));
      return shortWords.length > 0 && shortWords.every((w) => longWordSet.has(w));
    }),
  );
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;

export function sanitizeHex(hex, fallback = DEFAULT_ACCENT) {
  const val = String(hex || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(val) ? val.toUpperCase() : fallback;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(str, maxLen) {
  const s = String(str || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length <= maxLen) return s;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd()}…`;
}

function decodeBasicEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ');
}

/**
 * Self-contained cleaner/splitter for public SVG badge & OG endpoints.
 * Prevents raw iHeart key="value" attributes, spot-block markers, or bare URLs
 * from leaking onto embeddable badges and social cards.
 */
export function parseEdgeBroadcastTitle(rawTitle) {
  let text = String(rawTitle || '')
    .replace(/[\u02D7\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return { trackArtist: '', trackTitle: '', displayText: '' };

  const hasStructuredKeys =
    /\b(?:text|title|artist|song_spot|MediaBaseId|amgArtworkURL|amgTrackId|amgArtistId|spotInstanceId|itunesTrackId|cartcutId|length)="[^"]*"/i.test(
      text,
    );

  if (hasStructuredKeys) {
    const titleAttr = text.match(/(?:^|[,\s;-])(?:title|text)="([^"]+)"/i);
    const artistAttr = text.match(/(?:^|[,\s;-])artist="([^"]+)"/i);
    const prefixArtist = text.match(/^([^"=]+?)\s*-\s*(?:text|title)="/i);
    const spotMatch = text.match(/song_spot="([A-Z])"/i);
    const lenMatch = text.match(/\blength="(\d{2}:\d{2}:\d{2})"/i);

    const extractedTitle = titleAttr ? decodeBasicEntities(titleAttr[1]).trim() : '';
    const rawArtist = decodeBasicEntities(
      artistAttr ? artistAttr[1] : prefixArtist ? prefixArtist[1] : '',
    ).trim();
    const extractedArtist = rawArtist && !/^-+$/.test(rawArtist) ? rawArtist : '';

    const spot = spotMatch ? spotMatch[1].toUpperCase() : '';
    const len = lenMatch ? lenMatch[1] : '';
    const hasNonZeroLength = Boolean(len && len !== '00:00:00');
    const isRealLengthFeature =
      spot === 'F' && extractedArtist.length >= 2 && extractedTitle.length >= 2 && hasNonZeroLength;
    const isSpotBlock =
      /\bspot\s+block\b/i.test(extractedTitle) ||
      (len === '00:00:00' && spot !== 'M' && !(extractedArtist && extractedTitle)) ||
      spot === 'T' ||
      (spot === 'F' && !isRealLengthFeature);

    if (isSpotBlock) {
      return { trackArtist: '', trackTitle: '', displayText: '' };
    }

    if (extractedArtist && extractedTitle) {
      return {
        trackArtist: extractedArtist,
        trackTitle: extractedTitle,
        displayText: `${extractedArtist} — ${extractedTitle}`,
      };
    }
    if (extractedTitle && !/\b[a-zA-Z_]{2,24}\s*=\s*["'][^"']*["']/.test(extractedTitle)) {
      return { trackArtist: '', trackTitle: extractedTitle, displayText: extractedTitle };
    }
    return { trackArtist: '', trackTitle: '', displayText: '' };
  }

  text = decodeBasicEntities(text).replace(/\s+/g, ' ').trim();

  // Strip noisy trailing broadcast tags like [NG LQ]
  text = text
    .replace(/\s*\[(?:ng\s*lq|lq|hd|hq|live stream|stream|mp3|aac|clean|explicit|no intro|\d+\s*kbps)\]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    /\bspot\s+block\b/i.test(text) ||
    /^https?:\/\//i.test(text) ||
    /^www\./i.test(text) ||
    /^[a-z0-9-]+\.(com|org|net|fm|io|co|uk|de|fr)\b/i.test(text)
  ) {
    return { trackArtist: '', trackTitle: '', displayText: '' };
  }

  const idx = text.indexOf(' - ');
  if (idx > 0 && idx < text.length - 3) {
    const trackArtist = text.slice(0, idx).trim();
    const trackTitle = text.slice(idx + 3).trim();
    return {
      trackArtist,
      trackTitle,
      displayText: `${trackArtist} — ${trackTitle}`,
    };
  }

  return { trackArtist: '', trackTitle: text, displayText: text };
}

function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let text = rawText.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Shared compact JSON runner using Workers AI (env.AI) or Gemini API (env.GEMINI_API_KEY).
 * Mirrors model defaults and 404 fallback from aiClassify.js.
 */
async function runJsonAi({ systemPrompt, userPrompt, provider = 'auto', maxTokens = 220, temperature = 0.2 }, env = {}, timeoutMs = 10000) {
  const status = getAiStatus(env);
  const requested = ['cloudflare', 'gemini', 'auto'].includes(provider) ? provider : 'auto';
  const order =
    requested === 'cloudflare'
      ? ['cloudflare']
      : requested === 'gemini'
        ? ['gemini']
        : ['cloudflare', 'gemini'];

  let lastError = 'No AI provider configured';

  for (const p of order) {
    if (p === 'cloudflare' && status.cloudflare.configured) {
      const model = env.CF_AI_MODEL || DEFAULT_CF_MODEL;
      let timer;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Cloudflare AI timed out')), timeoutMs);
        });
        const res = await Promise.race([
          env.AI.run(model, {
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            max_tokens: maxTokens,
            temperature,
          }),
          timeoutPromise,
        ]);
        const content =
          res?.response ||
          res?.choices?.[0]?.message?.content ||
          (typeof res === 'string' ? res : '');
        const parsed = extractJsonObject(content);
        if (!parsed) throw new Error('Invalid JSON from Cloudflare AI');
        return { ok: true, data: parsed, provider: 'cloudflare', model };
      } catch (err) {
        lastError = err?.message || 'Cloudflare AI failed';
      } finally {
        clearTimeout(timer);
      }
    } else if (p === 'gemini' && status.gemini.configured) {
      const apiKey = String(env.GEMINI_API_KEY || '').trim();
      const primary = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
      const models = primary === DEFAULT_GEMINI_MODEL ? [primary, 'gemini-flash-latest'] : [primary];
      for (const model of models) {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: {
                temperature,
                maxOutputTokens: maxTokens,
                responseMimeType: 'application/json',
              },
            }),
          });
          if (!res.ok) {
            const err = new Error(`Gemini HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          const data = await res.json();
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const parsed = extractJsonObject(text);
          if (!parsed) throw new Error('Invalid JSON from Gemini');
          return { ok: true, data: parsed, provider: 'gemini', model };
        } catch (err) {
          lastError = err?.message || 'Gemini failed';
          if (err?.status !== 404) break;
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }

  return { ok: false, error: lastError };
}

/**
 * Extract song candidates ({ videoId, title, artist }) from a YouTube Music InnerTube search payload.
 */
export function extractYoutubeMusicCandidates(data) {
  const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs;
  const sections = Array.isArray(tabs)
    ? tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || []
    : [];
  const candidates = [];

  for (const section of sections) {
    const shelfItems = section?.musicShelfRenderer?.contents;
    if (!Array.isArray(shelfItems)) continue;

    for (const entry of shelfItems.slice(0, 6)) {
      const item = entry?.musicResponsiveListItemRenderer;
      if (!item) continue;
      const videoId =
        item?.playlistItemData?.videoId ||
        item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        '';
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;

      const cols = (item.flexColumns || []).map((fc) =>
        (fc?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [])
          .map((r) => r?.text || '')
          .join('')
          .trim(),
      );
      const title = cols[0] || '';
      const subParts = (cols[1] || '')
        .split(/\s*•\s*/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (!title || !subParts.length) continue;
      const firstLower = subParts[0].toLowerCase();
      if (firstLower === 'podcast' || firstLower === 'episode' || firstLower === 'playlist' || firstLower === 'album') {
        continue;
      }
      const artist =
        (firstLower === 'song' || firstLower === 'video') && subParts.length > 1
          ? subParts[1]
          : subParts[0];

      if (!artist) continue;
      candidates.push({ videoId, title, artist });
    }
  }

  return candidates;
}

/**
 * 1. Direct YouTube Music track link lookup via public InnerTube Songs search (zero API key).
 * Only returns a direct watch URL when artist + title pass strict confidence verification.
 */
export async function lookupYoutubeMusicTrack(artist, title, timeoutMs = 4500) {
  const cleanArtist = String(artist || '').trim().slice(0, 120);
  const cleanTitle = String(title || '').trim().slice(0, 140);
  if (!cleanArtist || !cleanTitle) {
    return { ok: false, found: false, links: {}, error: 'Missing artist or title' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://music.youtube.com',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20260101.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
        query: `${cleanArtist} ${cleanTitle}`,
        params: YTM_SONGS_SEARCH_PARAMS,
      }),
    });

    if (!res.ok) {
      res.body?.cancel?.();
      return { ok: true, found: false, links: {} };
    }

    const data = await res.json();
    const candidates = extractYoutubeMusicCandidates(data);
    const match = candidates.find((c) =>
      isStrictTrackMatch(cleanArtist, cleanTitle, c.artist, c.title),
    );
    if (!match) {
      return { ok: true, found: false, links: {} };
    }

    return {
      ok: true,
      found: true,
      links: {
        youtubeMusic: `https://music.youtube.com/watch?v=${match.videoId}`,
      },
      matchedArtist: match.artist,
      matchedTitle: match.title,
    };
  } catch {
    return { ok: true, found: false, links: {} };
  } finally {
    clearTimeout(timer);
  }
}

const LINER_NOTES_SYSTEM =
  'You are a knowledgeable late-night FM radio DJ. Return JSON ONLY: ' +
  '{"blurb":"2 concise sentences of FM-DJ context/vibe","moodTags":["tag1","tag2","tag3"]}. ' +
  'Do not invent chart stats or fake facts; focus on sonic mood, era, and listening vibe.';

/**
 * 2. Generate terse FM-DJ liner notes using Workers AI or Gemini.
 */
export async function generateLinerNotes({ station, artist, title, tags, provider } = {}, env = {}, timeoutMs = 10000) {
  const parts = [];
  if (station) parts.push(`Station:${String(station).trim().slice(0, 80)}`);
  if (artist) parts.push(`Artist:${String(artist).trim().slice(0, 100)}`);
  if (title) parts.push(`Title:${String(title).trim().slice(0, 120)}`);
  if (tags) parts.push(`Tags:${String(tags).trim().slice(0, 100)}`);
  if (!parts.length) {
    return { ok: false, error: 'Missing track or station context' };
  }

  const aiRes = await runJsonAi(
    {
      systemPrompt: LINER_NOTES_SYSTEM,
      userPrompt: parts.join(' | '),
      provider: String(provider || 'auto').toLowerCase(),
      maxTokens: 200,
      temperature: 0.4,
    },
    env,
    timeoutMs,
  );

  if (!aiRes.ok) return { ok: false, error: aiRes.error };

  const blurb = String(aiRes.data.blurb || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  if (!blurb) return { ok: false, error: 'AI returned empty liner notes' };

  const moodTags = Array.isArray(aiRes.data.moodTags)
    ? aiRes.data.moodTags
        .map((t) => String(t || '').trim().toLowerCase().slice(0, 28))
        .filter(Boolean)
        .slice(0, 3)
    : [];

  return {
    ok: true,
    blurb,
    moodTags,
    provider: aiRes.provider,
    model: aiRes.model,
  };
}

const VIBE_MATCH_SYSTEM =
  'Translate a radio mood query into Radio Browser filter JSON ONLY: ' +
  '{"tag":"","countrycode":"","language":"","codec":"","bitrateMin":"","note":"1 concise curator line","accentHex":"#46ABA0"}. ' +
  'Rules: tag=single lowercase genre/mood keyword or ""; countrycode=2 uppercase ISO letters or ""; language=lowercase english name or ""; ' +
  'codec=mp3|aac|ogg|flac|opus|""; bitrateMin=""|"64"|"128"|"192"|"256"; accentHex=6-digit hex color fitting the mood.';

/**
 * 3. Translate natural-language mood query into validated Radio Browser filter params.
 */
export async function matchVibeQuery({ query, provider } = {}, env = {}, timeoutMs = 10000) {
  const cleanQuery = String(query || '').trim().slice(0, 180);
  if (cleanQuery.length < 2) {
    return { ok: false, error: 'Query too short' };
  }

  const aiRes = await runJsonAi(
    {
      systemPrompt: VIBE_MATCH_SYSTEM,
      userPrompt: cleanQuery,
      provider: String(provider || 'auto').toLowerCase(),
      maxTokens: 180,
      temperature: 0.2,
    },
    env,
    timeoutMs,
  );

  if (!aiRes.ok) return { ok: false, error: aiRes.error };

  const raw = aiRes.data;
  const tag = String(raw.tag || '').trim().toLowerCase().replace(/[^a-z0-9\s-]/g, '').slice(0, 40);
  const ccRaw = String(raw.countrycode || '').trim().toUpperCase();
  const countrycode = /^[A-Z]{2}$/.test(ccRaw) ? ccRaw : '';
  const language = String(raw.language || '').trim().toLowerCase().replace(/[^a-z\s]/g, '').slice(0, 32);
  const codecRaw = String(raw.codec || '').trim().toLowerCase();
  const codec = VALID_CODECS.has(codecRaw) ? codecRaw : '';
  const bitrateRaw = String(raw.bitrateMin ?? '').trim();
  const bitrateMin = VALID_BITRATE_MINS.has(bitrateRaw) ? bitrateRaw : '';
  const note = String(raw.note || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const accentHex = sanitizeHex(raw.accentHex, DEFAULT_ACCENT);

  return {
    ok: true,
    tag,
    countrycode,
    language,
    codec,
    bitrateMin,
    note,
    accentHex,
    provider: aiRes.provider,
    model: aiRes.model,
  };
}

/**
 * 4. Fetch a single Radio Browser station by UUID.
 */
export async function fetchStationByUuidForEdge(uuid, timeoutMs = 4500) {
  const cleanUuid = String(uuid || '').trim();
  if (!UUID_RE.test(cleanUuid)) return null;
  const url = `https://de1.api.radio-browser.info/json/stations/byuuid/${encodeURIComponent(cleanUuid)}`;
  const data = await fetchJsonWithTimeout(url, timeoutMs);
  if (!Array.isArray(data) || !data.length) return null;
  return data[0] || null;
}

/**
 * 5. Zero-dependency crisp Swiss two-ink SVG pill badge (height="28", dynamic width).
 */
export function renderLiveBadgeSvg({ stationName, trackText, accentHex = DEFAULT_ACCENT } = {}) {
  const accent = sanitizeHex(accentHex, DEFAULT_ACCENT);
  const station = truncateText(stationName || 'SQUELCH RADIO', 32);
  const track = truncateText(trackText || '', 42);
  const label = track ? `${station} — ${track}` : station;

  const badgeWidth = 64;
  // Count Unicode code points and allow extra room for wide/non-Latin glyphs so text never clips or double-counts emoji
  const estTextWidth = Array.from(label).reduce((sum, ch) => sum + ((ch.codePointAt(0) || 0) > 0xff ? 12 : 7), 0);
  const labelWidth = Math.max(96, Math.ceil(estTextWidth) + 22);
  const totalWidth = badgeWidth + labelWidth;

  const safeLabel = escapeXml(label);
  const safeAria = escapeXml(`ON AIR: ${label}`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="28" viewBox="0 0 ${totalWidth} 28" role="img" aria-label="${safeAria}">
  <rect x="1" y="1" width="${totalWidth - 2}" height="26" rx="4" fill="#F6F3EC" stroke="#111111" stroke-width="2"/>
  <rect x="1" y="1" width="${badgeWidth}" height="26" rx="3" fill="${accent}" stroke="#111111" stroke-width="2"/>
  <circle cx="13" cy="14" r="3.5" fill="#111111"/>
  <text x="21" y="18" fill="#111111" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="10" font-weight="800" letter-spacing="0.6">ON AIR</text>
  <text x="${badgeWidth + 11}" y="18" fill="#111111" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="11" font-weight="700">${safeLabel}</text>
</svg>`;
}

/**
 * 6. Zero-dependency 1200x630 Swiss gig-poster SVG card for social/OG previews.
 */
export function renderLiveOgSvg({ stationName, trackTitle, trackArtist, metaLine, accentHex = DEFAULT_ACCENT } = {}) {
  const accent = sanitizeHex(accentHex, DEFAULT_ACCENT);
  const station = truncateText(stationName || 'SQUELCH RADIO', 42);
  const rawHeadline = trackTitle || station;
  const headline = truncateText(rawHeadline.toUpperCase(), 34);
  const subline = trackTitle
    ? truncateText(trackArtist || station, 54)
    : truncateText('LIVE STREAM ON SQUELCH RADIO', 54);
  const meta = truncateText(metaLine || 'SQUELCH · LIVE GLOBAL RADIO', 68);

  const headlineUnits = Array.from(headline).reduce((sum, ch) => sum + ((ch.codePointAt(0) || 0) > 0xff ? 1.45 : 1), 0);
  const fontSize = headlineUnits > 28 ? 44 : headlineUnits > 22 ? 52 : headlineUnits > 16 ? 64 : 82;

  // Build crisp dial tick marks along the bottom band
  const ticks = [];
  for (let i = 0; i <= 40; i++) {
    const x = 76 + i * 26.2;
    const isMajor = i % 5 === 0;
    const y1 = isMajor ? 470 : 482;
    ticks.push(`<line x1="${x.toFixed(1)}" y1="${y1}" x2="${x.toFixed(1)}" y2="500" stroke="#111111" stroke-width="${isMajor ? 3 : 1.5}"/>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${escapeXml(`${station} — ${rawHeadline}`)}">
  <rect width="1200" height="630" fill="#111111"/>
  <rect x="24" y="24" width="1152" height="582" fill="${accent}" stroke="#F6F3EC" stroke-width="4"/>
  <rect x="44" y="44" width="1112" height="542" fill="${accent}" stroke="#111111" stroke-width="4"/>

  <!-- Top bar: ON AIR stamp + Station label -->
  <rect x="76" y="76" width="154" height="44" fill="#111111"/>
  <circle cx="102" cy="98" r="7" fill="${accent}"/>
  <text x="122" y="106" fill="#F6F3EC" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="22" font-weight="800" letter-spacing="2">ON AIR</text>
  <text x="256" y="106" fill="#111111" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="22" font-weight="800" letter-spacing="1">${escapeXml(station.toUpperCase())}</text>
  <line x1="76" y1="142" x2="1124" y2="142" stroke="#111111" stroke-width="4"/>

  <!-- Giant stepped-shadow headline -->
  <text x="86" y="302" fill="#111111" fill-opacity="0.22" font-family="ui-sans-serif, system-ui, -apple-system, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="900" letter-spacing="-2">${escapeXml(headline)}</text>
  <text x="81" y="297" fill="#F6F3EC" font-family="ui-sans-serif, system-ui, -apple-system, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="900" letter-spacing="-2">${escapeXml(headline)}</text>
  <text x="76" y="292" fill="#111111" font-family="ui-sans-serif, system-ui, -apple-system, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="900" letter-spacing="-2">${escapeXml(headline)}</text>

  <!-- Subline -->
  <text x="76" y="370" fill="#111111" font-family="ui-sans-serif, system-ui, -apple-system, Helvetica, Arial, sans-serif" font-size="34" font-weight="800">${escapeXml(subline)}</text>

  <!-- Radio dial ticks -->
  <line x1="76" y1="500" x2="1124" y2="500" stroke="#111111" stroke-width="3"/>
  ${ticks.join('\n  ')}
  <rect x="596" y="458" width="8" height="44" fill="#F6F3EC" stroke="#111111" stroke-width="2"/>

  <!-- Footer meta line -->
  <text x="76" y="550" fill="#111111" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="22" font-weight="800" letter-spacing="1">${escapeXml(meta.toUpperCase())}</text>
  <text x="1124" y="550" text-anchor="end" fill="#111111" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="22" font-weight="900" letter-spacing="3">SQUELCH</text>
</svg>`;
}
