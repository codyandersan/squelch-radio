/**
 * Stream title cleaning, mojibake recovery, generalized structured ICY parsing,
 * fuzzy station-identity matching, and 5-state broadcast classification:
 *   'song' | 'show' | 'ad' | 'talk' | 'live'
 */

import { CONFIG } from '../config.js';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

const STATION_STOP_WORDS = new Set([
  'fm', 'am', 'hd', 'radio', 'station', 'live', 'online', 'stream', 'streaming',
  'mp3', 'aac', 'aac+', 'kbps', 'the', 'la', 'los', 'angeles', 'london', 'new', 'york',
  'uk', 'us', 'usa', 'australia', 'kampala', 'deutschland', 'france',
]);

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-z]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

export function fixMojibake(str) {
  if (!str || !/[ÃÂâð]/.test(str)) return str;
  try {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code > 255) return str;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return str;
  }
}


// Normalize Unicode dash/minus lookalikes (e.g. U+02D7 '˗', U+2010..2015, U+2212 '−', U+FF0D '－')
const UNICODE_DASH_RE = /[\u02D7\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

export function normalizeUnicodeDashes(str) {
  return (str || '').replace(UNICODE_DASH_RE, '-');
}

export function normalizeForCompare(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function identityTokens(str) {
  return normalizeForCompare(str)
    .split(/\s+/)
    .filter((tok) => tok && !/^\d+(\.\d+)?$/.test(tok) && !STATION_STOP_WORDS.has(tok));
}

export function matchesStationIdentity(candidate, stationName = '', icyName = '') {
  const normCand = normalizeForCompare(candidate);
  if (!normCand) return false;

  const refs = [stationName, icyName].filter(Boolean);
  for (const ref of refs) {
    const normRef = normalizeForCompare(ref);
    if (!normRef) continue;
    if (normCand === normRef) return true;

    const candTokens = identityTokens(candidate);
    const refTokens = identityTokens(ref);
    if (candTokens.length === 0 || refTokens.length === 0) continue;

    const refSet = new Set(refTokens);
    const matched = candTokens.filter((t) => refSet.has(t));
    if (
      matched.length === candTokens.length &&
      (matched.length >= 2 || (refTokens.length === 1 && matched[0].length >= 3))
    ) {
      return true;
    }

    const candSet = new Set(candTokens);
    const refMatched = refTokens.filter((t) => candSet.has(t));
    if (
      refMatched.length === refTokens.length &&
      candTokens.length <= refTokens.length + 1 &&
      refTokens.length >= 1 &&
      refTokens.join('').length >= 3
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Generalized structured ICY extractor (iHeartRadio, StreamGuys, Triton, etc.).
 * Handles any `key="value"` broadcast payload including:
 *   - text="Spot Block End" amgTrackId="9876543" length="00:00:00"
 *   - title="Give Me Everything" artist="PITBULL / NE-YO",url="song_spot="M" amgArtworkURL="..."
 */
export function extractStructuredIcy(raw) {
  if (!raw || typeof raw !== 'string') {
    return { text: '', songSpot: '', length: '', amgArtworkUrl: '', isStructured: false };
  }

  let text = fixMojibake(raw);
  text = normalizeUnicodeDashes(text).replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Detect any broadcast key="value" attribute syntax BEFORE decoding HTML entities so &quot; won't break attribute quotes
  const hasStructuredKeys =
    /\b(?:text|title|artist|song_spot|MediaBaseId|amgArtworkURL|amgTrackId|amgArtistId|spotInstanceId|itunesTrackId|cartcutId|length)="[^"]*"/i.test(
      text,
    );

  if (!hasStructuredKeys) {
    return {
      text: normalizeUnicodeDashes(decodeHtmlEntities(text)).replace(/\s+/g, ' ').trim(),
      songSpot: '',
      length: '',
      amgArtworkUrl: '',
      isStructured: false,
    };
  }

  const titleAttr = text.match(/(?:^|[,\s;-])(?:title|text)="([^"]+)"/i);
  const artistAttr = text.match(/(?:^|[,\s;-])artist="([^"]+)"/i);
  const prefixArtist = text.match(/^([^"=]+?)\s*[-–—]\s*(?:text|title)="/i);
  const spotMatch = text.match(/song_spot="([A-Z])"/i);
  const lenMatch = text.match(/\blength="(\d{2}:\d{2}:\d{2})"/i);
  const artMatch = text.match(/amgArtworkURL="(https?:\/\/[^"]+)"/i);

  const extractedTitle = titleAttr ? decodeHtmlEntities(titleAttr[1]).trim() : '';
  const rawArtist = decodeHtmlEntities(
    artistAttr ? artistAttr[1] : prefixArtist ? prefixArtist[1] : '',
  ).trim();
  const extractedArtist = rawArtist && !/^[-–—]+$/.test(rawArtist) ? rawArtist : '';

  let cleanedText = '';
  if (extractedTitle && extractedArtist) {
    cleanedText = `${extractedArtist} - ${extractedTitle}`;
  } else if (extractedTitle) {
    cleanedText = extractedTitle;
  } else {
    cleanedText = decodeHtmlEntities(
      text
        .replace(/,?\s*\b[a-zA-Z_][a-zA-Z0-9_]*="(?=[a-zA-Z_][a-zA-Z0-9_]*=")/g, ' ')
        .replace(/,?\s*\b[a-zA-Z_][a-zA-Z0-9_]*="[^"]*"/g, '')
        .replace(/\b[A-Z]"\s*$/g, '')
        .replace(/^[\s,;:\-–—]+|[\s,;:\-–—]+$/g, '')
        .trim(),
    );
  }

  return {
    text: cleanedText,
    songSpot: spotMatch ? spotMatch[1].toUpperCase() : '',
    length: lenMatch ? lenMatch[1] : '',
    amgArtworkUrl: artMatch ? decodeHtmlEntities(artMatch[1]).replace(/^http:\/\//i, 'https://') : '',
    isStructured: true,
  };
}

export function cleanRawStreamTitle(raw, stationName = '') {
  const structured = extractStructuredIcy(raw);
  let text = structured.text;
  if (!text) return '';

  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }

  if (stationName && stationName.length >= 3) {
    const escaped = stationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\s*[|\\-–—•/]\\s*${escaped}\\s*$`, 'i'), '').trim();
  }

  // Strip noisy trailing broadcast/encoder tags ([NG LQ], [LQ], [HD], [HQ], [Clean], [Explicit])
  text = text
    .replace(/\s*\[(?:ng\s*lq|lq|hd|hq|live stream|stream|mp3|aac|clean|explicit|no intro|\d+\s*kbps)\]\s*/gi, ' ')
    .replace(/\s*\((on air|live stream|listen live)\)\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  return text;
}

export function parseTrackString(cleaned, stationName = '', icyName = '') {
  if (!cleaned) {
    return { artist: '', title: '', hasArtistTitleShape: false };
  }

  const normalized = normalizeUnicodeDashes(cleaned);
  const parts = normalized
    .split(/\s+-\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 2) {
    if (
      parts.length >= 3 &&
      (stationName || icyName) &&
      matchesStationIdentity(parts[0], stationName, icyName)
    ) {
      return {
        artist: parts[1],
        title: parts[2],
        hasArtistTitleShape: true,
      };
    }
    return {
      artist: parts[0],
      title: parts[1],
      hasArtistTitleShape: true,
    };
  }

  const pipeParts = normalized
    .split(/\s+\|\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (pipeParts.length === 2 && !looksLikeUnhandledMetadata(normalized)) {
    return {
      artist: pipeParts[0],
      title: pipeParts[1],
      hasArtistTitleShape: true,
    };
  }

  const colonIdx = cleaned.indexOf(' : ');
  if (colonIdx > 1 && colonIdx < cleaned.length - 3) {
    return {
      artist: cleaned.slice(0, colonIdx).trim(),
      title: cleaned.slice(colonIdx + 3).trim(),
      hasArtistTitleShape: true,
    };
  }

  return { artist: '', title: cleaned, hasArtistTitleShape: false };
}

export function formatDisplayStationName(name) {
  if (!name) return 'Unnamed Station';
  let out = name
    .replace(/^[\s\-–—>:*•|]+/, '')
    .replace(/\s*\((?:mp3|aac\+?|ogg|flac|hls|\d+\s*k(?:bps)?|live|hd)[^)]*\)\s*$/gi, '')
    .replace(/\s*[-–—|]\s*\d{2,3}\.\d\s*(?:fm|am)\b.*$/i, '')
    .replace(/\s*[-–—|]\s*\d{2,3}\s*k(?:bps)?\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out || name.trim();
}

const DISPLAY_ACRONYMS = new Set([
  'DJ', 'MC', 'FM', 'UK', 'US', 'USA', 'NYC', 'LA', 'TV',
  'II', 'III', 'IV', 'VIP', 'BBC', 'NTS', 'KIIS', 'EP', 'LP',
  'HD', 'HQ', 'R&B', 'ID', 'OK',
]);

const DISPLAY_CONNECTORS = new Set([
  'a', 'an', 'and', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with', 'vs',
]);

const CONTRACTION_SUFFIXES = new Set(['ll', 've', 're', 'em']);

function titleCaseSegment(segment, allowConnectorLower) {
  if (!segment) return segment;
  const upper = segment.toUpperCase();
  if (DISPLAY_ACRONYMS.has(upper)) return upper;

  const lower = segment.toLowerCase();
  if (allowConnectorLower && DISPLAY_CONNECTORS.has(lower)) return lower;

  // Handle apostrophe words: "DON'T" -> "Don't", "O'REILLY" -> "O'Reilly", "D'ANGELO" -> "D'Angelo"
  if (lower.includes("'") || lower.includes('\u2019')) {
    const parts = lower.split(/(['\u2019])/);
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === "'" || part === '\u2019') {
        out += part;
        continue;
      }
      if (!part) continue;
      if (i === 0) {
        out += part[0].toUpperCase() + part.slice(1);
      } else {
        const prevWord = i >= 2 ? parts[i - 2] : '';
        const shouldCap =
          prevWord.length === 1 &&
          prevWord !== 'i' &&
          part.length >= 2 &&
          !CONTRACTION_SUFFIXES.has(part);
        out += shouldCap ? part[0].toUpperCase() + part.slice(1) : part;
      }
    }
    return out;
  }

  return lower[0].toUpperCase() + lower.slice(1);
}

/**
 * Convert predominantly ALL-CAPS broadcast strings into natural Title Case.
 * Leaves mixed-case strings untouched (e.g. "iPhone", "McCartney", "Housewife", "DeLaSoul").
 */
export function toDisplayCase(str) {
  if (!str) return '';
  const s = String(str).trim();
  if (!s) return '';

  if (!/[A-Z][^A-Za-z]*[A-Z]/.test(s) || /[a-z]/.test(s)) {
    return s;
  }

  const tokens = s.split(/(\s+)/);
  let seenWord = false;
  let forceCapNext = true;

  return tokens
    .map((tok) => {
      if (/^\s+$/.test(tok) || !tok) return tok;

      const m = tok.match(/^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u);
      const leading = m ? m[1] : '';
      const core = m ? m[2] : tok;
      const trailing = m ? m[3] : '';

      if (!core) {
        if (/[\-–—:(\[{]/.test(tok)) {
          forceCapNext = true;
        }
        return tok;
      }

      const opensGroup = /[(\[{]/.test(leading);
      const isFirstOrBoundary = !seenWord || forceCapNext || opensGroup;

      const subParts = core.split(/([\-–—])/);
      const transformed = subParts
        .map((part, idx) => {
          if (part === '-' || part === '–' || part === '—') return part;
          const afterDash = idx > 0;
          const allowConnectorLower = !isFirstOrBoundary && !afterDash;
          return titleCaseSegment(part, allowConnectorLower);
        })
        .join('');

      seenWord = true;
      forceCapNext = /[:\-–—]$/.test(trailing);

      return `${leading}${transformed}${trailing}`;
    })
    .join('');
}

export function getStationInitials(name) {
  const words = (formatDisplayStationName(name) || 'FM')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return 'FM';
}

export function hasNonLatinScript(str) {
  return /[^\u0000-\u024F\u2000-\u206F]/.test(str || '');
}

const MUSIC_PRIOR_TAGS = [
  'pop', 'rock', 'hits', 'mainstream', 'top 40', 'top40', 'dance', 'electronic', 'house', 'techno',
  'jazz', 'classical', 'blues', 'soul', 'funk', 'r&b', 'hip hop', 'hiphop', 'rap', 'indie',
  'alternative', 'metal', 'punk', 'country', 'folk', 'reggae', 'latin', 'bollywood', 'hindi',
  'desi', 'oldies', '80s', '90s', '70s', 'music', 'charts', 'chill', 'ambient', 'lounge', 'disco',
];

function isTalkStationPrior(stationTags = []) {
  const tags = (stationTags || []).map((t) => String(t).toLowerCase());
  let talkScore = 0;
  let musicScore = 0;
  for (const t of tags) {
    if (CONFIG.talkDetection.talkStationTags.some((kw) => t.includes(kw))) talkScore += 1;
    if (MUSIC_PRIOR_TAGS.some((kw) => t.includes(kw))) musicScore += 1;
  }
  return talkScore > 0 && talkScore > musicScore;
}

function isSloganText(str) {
  return CONFIG.talkDetection.sloganPatterns.some((re) => re.test(str || ''));
}

function isAdText(str) {
  return CONFIG.talkDetection.adPatterns.some((re) => re.test(str || ''));
}

const ENCODER_PLACEHOLDER_RE =
  /^(?:no\s*meta(?:data)?|stream\s*(?:offline|online|title|name|error|down)|auto\s*dj|autodj|buffering|connecting|loading|silence|dead\s*air|test\s*tone|default(?:\s*title)?|placeholder|untitled|unknown(?:\s*(?:artist|title|track))?|n\/a|none|null|undefined|station\s*id|legal\s*id|sweeper|jingle|bumper|promo|liner|toh|top\s+of\s+(?:the\s+)?hour|live\s+stream|live\s+broadcast|on\s+air|now\s+playing|offline|icecast|shoutcast|sam\s+broadcaster|radioboss|azuracast|centovacast)$/i;

const CONFIG_KV_ATTR_RE = /\b[a-zA-Z_][a-zA-Z0-9_.-]{1,28}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;,]+)/;
const MARKUP_OR_BRACE_RE = /[<>{}]|&(?:lt|gt|quot);|<\?xml|CDATA/i;
const MEDIA_EXT_RE = /\.(?:mp3|aac|m3u8?|pls|ogg|opus|flac|wav|wma|xml|json)(?:\?|$|\b)/i;
const FILE_PATH_RE = /^[a-z]:\\|^\/(?:var|usr|home|tmp|opt|stream|audio|radio)\//i;
const URL_PROTO_RE = /^https?:\/\//i;
const WWW_RE = /\bwww\./i;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const LONG_HEX_RE = /[0-9a-f]{16,}/i;
const CONFIG_TECH_RE =
  /\b(?:mp3|aac\+?|ogg|opus|flac|wav|wma|khz|hz|kbps|bps|bitrate|samplerate|sample_rate|codec|mono|stereo|channels?|encoder|icecast|shoutcast|autodj|auto_dj|radioboss|azuracast|centovacast|trackid|metadata|buffer|host|port|mode)\b/i;
const KV_COLON_SEGMENT_RE = /^[a-z_][a-z0-9_.-]{1,24}\s*:\s*\S+/i;
const NUMERIC_SEGMENT_RE = /^\d+(?:\.\d+)?(?:\s*(?:kbps|hz|khz|ch|bps))?$/i;
const SIMPLE_NUMERIC_TITLE_RE = /^\d{1,4}(?:[:/]\d{1,2})?$/;

/**
 * Returns true if the trimmed string looks like raw unhandled metadata,
 * encoder/stream settings, config dumps, or system placeholders rather than
 * a human-readable song or show title.
 */
export function looksLikeUnhandledMetadata(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  if (!s) return false;

  // Key-value attribute/setting syntax (e.g. song_spot="M", bitrate=128, MediaBaseId=...)
  if (CONFIG_KV_ATTR_RE.test(s)) return true;

  // HTML/XML/JSON/template braces or escaped angle/quote entities
  if (MARKUP_OR_BRACE_RE.test(s)) return true;

  // Pipe/semicolon technical config dumps (e.g. AAC|48000|2 or bitrate:128;mode:stereo)
  const delimSegments = s
    .split(/[|;]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (delimSegments.length >= 2) {
    const hasTechWord = delimSegments.some((seg) => CONFIG_TECH_RE.test(seg));
    const numericCount = delimSegments.filter((seg) => NUMERIC_SEGMENT_RE.test(seg)).length;
    const kvColonCount = delimSegments.filter((seg) => KV_COLON_SEGMENT_RE.test(seg)).length;
    if (
      (delimSegments.length >= 3 && (hasTechWord || numericCount >= 2)) ||
      (delimSegments.length >= 2 && hasTechWord && (/\d/.test(s) || kvColonCount >= 1)) ||
      (delimSegments.length >= 2 && kvColonCount >= 2 && /\d/.test(s)) ||
      numericCount >= 2
    ) {
      return true;
    }
  }

  // File paths / media extensions
  if (MEDIA_EXT_RE.test(s) || FILE_PATH_RE.test(s)) return true;

  // URLs, emails, IPs, UUIDs
  if (URL_PROTO_RE.test(s) || WWW_RE.test(s) || IPV4_RE.test(s) || EMAIL_RE.test(s) || UUID_RE.test(s)) {
    return true;
  }

  // Encoder / broadcast status placeholders (whole-string or bracketed match)
  const unbracketed = s
    .replace(/^\[\s*(.+?)\s*\]$/, '$1')
    .replace(/^\(\s*(.+?)\s*\)$/, '$1')
    .trim();
  if (ENCODER_PLACEHOLDER_RE.test(unbracketed)) return true;

  // >= 16 consecutive hex/digit chars (hashes, IDs, tokens)
  if (LONG_HEX_RE.test(s)) return true;

  // Pure symbol/punctuation junk or non-title numeric dumps (allow simple titles like "1999", "2002", "4:44")
  if (!/\p{L}/u.test(s) && !SIMPLE_NUMERIC_TITLE_RE.test(s)) return true;

  return false;
}

function isUrlOrJunk(str) {
  return CONFIG.talkDetection.urlOrJunkPatterns.some((re) => re.test(str || ''));
}

function isShowOrMixText(str, artist = '') {
  if (/^various\s+artists$/i.test(artist.trim())) return true;
  return CONFIG.talkDetection.showMixPatterns.some((re) => re.test(str || ''));
}

function matchesStrictTalkKeyword(str) {
  const lower = (str || '').toLowerCase();
  for (const kw of CONFIG.talkDetection.strictTalkKeywords) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|\\b)${escaped}(\\b|$)`, 'i').test(lower)) {
      return kw;
    }
  }
  return null;
}

/**
 * Classify a broadcast metadata snapshot into one of 5 honest kinds:
 *   - 'song' : Confirmed music track
 *   - 'show' : DJ mix / continuous set / radio program
 *   - 'ad'   : Commercial break / spot block / corporate sponsor
 *   - 'talk' : Positive evidence of talk, news, traffic, weather
 *   - 'live' : Neutral live broadcast (empty ICY, bare URL, station slogan, unverified title on music station)
 */
export function classifyBroadcast({
  raw = '',
  stationName = '',
  icyName = '',
  stationTags = [],
  artworkStatus = 'none',
  override = 'auto',
}) {
  const structured = extractStructuredIcy(raw);
  const cleaned = cleanRawStreamTitle(raw, stationName);
  const parsed = parseTrackString(cleaned, stationName, icyName);
  const talkPrior = isTalkStationPrior(stationTags);

  const isRepeat = /\(r\)\s*$/i.test(parsed.title || cleaned);
  const stripRepeat = (s) => (s || '').replace(/\s*\(r\)\s*$/i, '').trim();

  // Manual per-station override escape hatch
  if (override && override !== 'auto') {
    if (override === 'ad') {
      return { kind: 'ad', reason: 'user-override:ad', artist: '', title: cleaned, isRepeat: false, structured };
    }
    if (override === 'talk') {
      return { kind: 'talk', reason: 'user-override:talk', artist: '', title: cleaned, isRepeat, structured };
    }
    if (override === 'show') {
      return {
        kind: 'show',
        reason: 'user-override:show',
        artist: parsed.artist || stationName,
        title: stripRepeat(parsed.title || cleaned || stationName),
        isRepeat,
        structured,
      };
    }
    if (override === 'song') {
      return {
        kind: 'song',
        reason: 'user-override:song',
        artist: parsed.artist || stationName,
        title: parsed.title || cleaned || stationName,
        isRepeat: false,
        structured,
      };
    }
  }

  // 1. Empty ICY title
  if (!cleaned || cleaned.length < 2) {
    return {
      kind: talkPrior ? 'talk' : 'live',
      reason: talkPrior ? 'empty-on-talk-station' : 'empty-on-music-station',
      artist: '',
      title: '',
      isRepeat: false,
      structured,
    };
  }

  // 2. Explicit ad-insertion markers: Spot Block Start/End, or zero-length non-music spot
  const hasRealArtistTitle = parsed.hasArtistTitleShape && parsed.artist.length >= 2 && parsed.title.length >= 2;
  const hasNonZeroLength = Boolean(structured.length && structured.length !== '00:00:00');
  if (
    /\bspot\s+block\b/i.test(cleaned) ||
    (structured.length === '00:00:00' && structured.songSpot !== 'M' && !hasRealArtistTitle)
  ) {
    return { kind: 'ad', reason: 'spot-block-marker', artist: '', title: '', isRepeat: false, structured };
  }
  // iHeartRadio uses song_spot="F" (feature/filler) for REAL songs with artist + title + duration!
  const isRealLengthFeature = structured.songSpot === 'F' && hasRealArtistTitle && hasNonZeroLength;
  if (
    (structured.songSpot === 'F' || structured.songSpot === 'T') &&
    artworkStatus !== 'found' &&
    !isRealLengthFeature
  ) {
    return {
      kind: structured.songSpot === 'F' ? 'ad' : 'talk',
      reason: `structured-spot:${structured.songSpot}`,
      artist: '',
      title: '',
      isRepeat: false,
      structured,
    };
  }

  // 2.5. Unhandled metadata / encoder tags / config dumps / placeholders
  // Checked AFTER extractStructuredIcy / cleanRawStreamTitle so valid structured tracks are extracted first.
  if (looksLikeUnhandledMetadata(cleaned)) {
    return {
      kind: talkPrior ? 'talk' : 'live',
      reason: 'unhandled-metadata',
      artist: '',
      title: '',
      isRepeat: false,
      structured,
    };
  }

  // 3. Bare URL or junk placeholder -> neutral LIVE
  if (isUrlOrJunk(cleaned)) {
    return {
      kind: talkPrior ? 'talk' : 'live',
      reason: 'url-or-placeholder',
      artist: '',
      title: '',
      isRepeat: false,
      structured,
    };
  }

  // 4. Unsplit string equals station identity or slogan -> neutral LIVE
  if (!parsed.hasArtistTitleShape && (matchesStationIdentity(cleaned, stationName, icyName) || isSloganText(cleaned))) {
    return {
      kind: talkPrior ? 'talk' : 'live',
      reason: isSloganText(cleaned) ? 'station-slogan' : 'equals-station',
      artist: '',
      title: '',
      isRepeat: false,
      structured,
    };
  }

  // 5. Ad/corporate advertiser check (e.g. "Topdog Technologies, Inc - Topdog Technologies, Inc")
  if (artworkStatus !== 'found' && structured.songSpot !== 'M' && isAdText(cleaned)) {
    return { kind: 'ad', reason: 'ad-or-corporate-pattern', artist: '', title: '', isRepeat: false, structured };
  }

  // 6. Inspect both halves of an "Artist - Title" split
  if (parsed.hasArtistTitleShape) {
    // Never emit raw settings, tags, or placeholders inside artist or title halves
    if (
      looksLikeUnhandledMetadata(parsed.artist) ||
      looksLikeUnhandledMetadata(parsed.title) ||
      looksLikeUnhandledMetadata(stripRepeat(parsed.title))
    ) {
      return {
        kind: talkPrior ? 'talk' : 'live',
        reason: 'unhandled-metadata',
        artist: '',
        title: '',
        isRepeat: false,
        structured,
      };
    }

    // Identical halves without artwork (e.g. "Geico - Geico" or "Topdog - Topdog") -> ad/bumper
    if (
      artworkStatus !== 'found' &&
      normalizeForCompare(parsed.artist) === normalizeForCompare(parsed.title) &&
      normalizeForCompare(parsed.artist).length >= 3
    ) {
      return { kind: 'ad', reason: 'duplicate-halves-no-art', artist: '', title: '', isRepeat: false, structured };
    }

    const artistIsStation = matchesStationIdentity(parsed.artist, stationName, icyName);
    const titleIsStation = matchesStationIdentity(parsed.title, stationName, icyName);
    const artistIsSlogan = isSloganText(parsed.artist);
    const titleIsSlogan = isSloganText(parsed.title);

    if ((artistIsStation && titleIsSlogan) || (titleIsStation && artistIsSlogan) || (artistIsStation && titleIsStation)) {
      return { kind: 'live', reason: 'station-id-slogan-pair', artist: '', title: '', isRepeat: false, structured };
    }

    if (artistIsStation && !titleIsStation) {
      const talkKw = matchesStrictTalkKeyword(parsed.title);
      if (talkKw && artworkStatus !== 'found') {
        return { kind: 'talk', reason: `channel-talk:${talkKw}`, artist: parsed.artist, title: parsed.title, isRepeat, structured };
      }
      if (artworkStatus !== 'found' || isRepeat) {
        return {
          kind: 'show',
          reason: 'channel-prefixed-show',
          artist: parsed.artist,
          title: stripRepeat(parsed.title),
          isRepeat,
          structured,
        };
      }
    }

    if (titleIsStation && !artistIsStation) {
      return { kind: 'live', reason: 'trailing-station-id', artist: '', title: '', isRepeat: false, structured };
    }

    if (isShowOrMixText(cleaned, parsed.artist)) {
      const isExplicitSetOrRepeat =
        isRepeat ||
        /^various\s+artists$/i.test(parsed.artist.trim()) ||
        /\b(?:dj\s+set|live\s+set|guest\s+mix|minimix|megamix|mini\s+mix|mega\s+mix|non[\s-]?stop\s+mix|episode\s*#?\d+|with\s+dj)\b/i.test(cleaned);
      if (artworkStatus !== 'found' || isExplicitSetOrRepeat) {
        return {
          kind: 'show',
          reason: 'mix-or-set-pattern',
          artist: parsed.artist,
          title: stripRepeat(parsed.title),
          isRepeat,
          structured,
        };
      }
    }

    const talkKw = matchesStrictTalkKeyword(cleaned);
    if (talkKw && artworkStatus !== 'found' && structured.songSpot !== 'M') {
      return { kind: 'talk', reason: `keyword:${talkKw}`, artist: '', title: cleaned, isRepeat: false, structured };
    }

    return {
      kind: 'song',
      reason: artworkStatus === 'found' ? 'artist-title-with-art' : 'artist-title-shape',
      artist: parsed.artist,
      title: stripRepeat(parsed.title),
      isRepeat,
      structured,
    };
  }

  // 7. No "Artist - Title" shape
  if (isShowOrMixText(cleaned)) {
    const isExplicitSetOrRepeat =
      isRepeat ||
      /\b(?:dj\s+set|live\s+set|guest\s+mix|minimix|megamix|mini\s+mix|mega\s+mix|non[\s-]?stop\s+mix|episode\s*#?\d+|with\s+dj)\b/i.test(cleaned);
    if (artworkStatus !== 'found' || isExplicitSetOrRepeat) {
      return { kind: 'show', reason: 'show-mix-unsplit', artist: stationName, title: stripRepeat(cleaned), isRepeat, structured };
    }
  }

  const talkKw = matchesStrictTalkKeyword(cleaned);
  if (talkKw && artworkStatus !== 'found' && structured.songSpot !== 'M') {
    return { kind: 'talk', reason: `keyword:${talkKw}`, artist: '', title: cleaned, isRepeat: false, structured };
  }

  if (artworkStatus === 'found') {
    return { kind: 'song', reason: 'unsplit-rescued-by-art', artist: '', title: stripRepeat(cleaned), isRepeat, structured };
  }

  return {
    kind: talkPrior ? 'talk' : 'live',
    reason: talkPrior ? 'unsplit-talk-prior' : 'unsplit-music-prior',
    artist: '',
    title: cleaned,
    isRepeat,
    structured,
  };
}
