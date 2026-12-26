/**
 * Ultra-low-token AI radio metadata classifier supporting:
 *   1. Cloudflare Workers AI (env.AI binding — hard-capped free tier, 0 API keys)
 *   2. Google Gemini API (gemini-flash-lite-latest — free tier with unbilled key)
 *
 * Output schema (~30-45 tokens):
 *   { kind: "song"|"show"|"ad"|"talk"|"live", artist: string, title: string, isRepeat: boolean, artworkQuery: string }
 */

const VALID_KINDS = new Set(['song', 'show', 'ad', 'talk', 'live']);

export const DEFAULT_CF_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
export const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';

// Kept intentionally terse (~52 tokens) to minimize token/neuron burn
const SYSTEM_PROMPT =
  'Classify radio stream text as JSON only: {"kind":"song|show|ad|talk|live","artist":"","title":"","isRepeat":false,"artworkQuery":""}. ' +
  'song=music track (fix film/artist order if needed; artworkQuery="Artist Title"). show=DJ mix/radio show. ad=commercial/sponsor/spot. talk=news/talk/weather. live=station slogan/ID.';

export function getAiStatus(env = {}) {
  const cfModel = env.CF_AI_MODEL || DEFAULT_CF_MODEL;
  const geminiModel = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const hasCf = Boolean(env.AI && typeof env.AI.run === 'function');
  const hasGemini = Boolean(env.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim().length > 10);

  return {
    cloudflare: { configured: hasCf, model: cfModel },
    gemini: { configured: hasGemini, model: geminiModel },
    available: hasCf || hasGemini,
  };
}

function buildCompactUserPrompt({ station, tags, icyName, rawTitle }) {
  const parts = [];
  if (station) parts.push(`S:${String(station).slice(0, 60)}`);
  if (tags) parts.push(`T:${String(tags).slice(0, 50)}`);
  if (icyName && icyName !== station) parts.push(`I:${String(icyName).slice(0, 40)}`);
  parts.push(`R:${String(rawTitle || '').slice(0, 140)}`);
  return parts.join(' | ');
}

export function parseAiJsonResponse(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let text = rawText.trim();
  // Strip optional markdown fences
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    const kind = String(obj.kind || '').toLowerCase().trim();
    if (!VALID_KINDS.has(kind)) return null;
    return {
      kind,
      artist: String(obj.artist || '').trim().slice(0, 120),
      title: String(obj.title || '').trim().slice(0, 140),
      isRepeat: Boolean(obj.isRepeat),
      artworkQuery: String(obj.artworkQuery || '').trim().slice(0, 140),
    };
  } catch {
    return null;
  }
}

async function runCloudflareAi(userPrompt, env, timeoutMs = 10000) {
  const model = env.CF_AI_MODEL || DEFAULT_CF_MODEL;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Cloudflare AI timed out')), timeoutMs);
  });

  try {
    const res = await Promise.race([
      env.AI.run(model, {
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: 180,
        temperature: 0,
      }),
      timeoutPromise,
    ]);

    const content =
      res?.response ||
      res?.choices?.[0]?.message?.content ||
      (typeof res === 'string' ? res : '');
    const parsed = parseAiJsonResponse(content);
    if (!parsed) throw new Error('Invalid JSON from Cloudflare AI');
    return { ...parsed, provider: 'cloudflare', model };
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiModel(model, userPrompt, apiKey, timeoutMs) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 180,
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
    const parsed = parseAiJsonResponse(text);
    if (!parsed) throw new Error('Invalid JSON from Gemini');
    return { ...parsed, provider: 'gemini', model };
  } finally {
    clearTimeout(timer);
  }
}

async function runGeminiAi(userPrompt, env, timeoutMs = 10000) {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  const primary = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const models = primary === DEFAULT_GEMINI_MODEL ? [primary, 'gemini-flash-latest'] : [primary];

  let lastErr = null;
  for (const model of models) {
    try {
      return await callGeminiModel(model, userPrompt, apiKey, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404) throw err;
    }
  }
  throw lastErr || new Error('Gemini failed');
}

export async function classifyWithAi(input, env = {}, timeoutMs = 10000) {
  const status = getAiStatus(env);
  const requested = ['cloudflare', 'gemini', 'auto'].includes(input.provider) ? input.provider : 'auto';
  const userPrompt = buildCompactUserPrompt(input);

  const order =
    requested === 'cloudflare'
      ? ['cloudflare']
      : requested === 'gemini'
        ? ['gemini']
        : ['cloudflare', 'gemini'];

  let lastError = 'No AI provider configured';

  for (const p of order) {
    if (p === 'cloudflare' && status.cloudflare.configured) {
      try {
        return { ok: true, ...(await runCloudflareAi(userPrompt, env, timeoutMs)) };
      } catch (err) {
        lastError = err?.message || 'Cloudflare AI failed';
      }
    } else if (p === 'gemini' && status.gemini.configured) {
      try {
        return { ok: true, ...(await runGeminiAi(userPrompt, env, timeoutMs)) };
      } catch (err) {
        lastError = err?.message || 'Gemini failed';
      }
    }
  }

  return { ok: false, error: lastError };
}
