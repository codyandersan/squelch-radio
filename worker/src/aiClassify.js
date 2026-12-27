/**
 * Ultra-low-token AI radio metadata classifier supporting:
 *   1. Google Gemini Decisions API (gemini-decision-2 — calibrated probabilities, $0 output tokens)
 *   2. Cloudflare Workers AI (env.AI binding — hard-capped free tier, 0 API keys)
 *   3. Google Gemini API (gemini-flash-lite-latest — free tier with unbilled key)
 *
 * Output schema (~30-45 tokens):
 *   { kind: "song"|"show"|"ad"|"talk"|"live", artist: string, title: string, isRepeat: boolean, artworkQuery: string }
 */

const VALID_KINDS = new Set(['song', 'show', 'ad', 'talk', 'live']);

export const DEFAULT_CF_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
export const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';
export const DEFAULT_DECISIONS_MODEL = 'gemini-decision-2';

const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';

// Kept intentionally terse (~52 tokens) to minimize token/neuron burn
const SYSTEM_PROMPT =
  'Classify radio stream text as JSON only: {"kind":"song|show|ad|talk|live","artist":"","title":"","isRepeat":false,"artworkQuery":""}. ' +
  'song=music track (fix film/artist order if needed; artworkQuery="Artist Title"). show=DJ mix/radio show. ad=commercial/sponsor/spot. talk=news/talk/weather. live=station slogan/ID.';

export function getAiStatus(env = {}) {
  const cfModel = env.CF_AI_MODEL || DEFAULT_CF_MODEL;
  const geminiModel = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const decisionsModel = env.GEMINI_DECISIONS_MODEL || DEFAULT_DECISIONS_MODEL;
  const hasCf = Boolean(env.AI && typeof env.AI.run === 'function');
  const hasGemini = Boolean(env.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim().length > 10);

  return {
    cloudflare: { configured: hasCf, model: cfModel },
    gemini: { configured: hasGemini, model: geminiModel },
    geminiDecisions: { configured: hasGemini, model: decisionsModel },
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

export function parseDecisionResponse(data, model) {
  const answers = data?.answers || {};
  const kindAns = answers.kind;
  const repAns = answers.is_repeat;
  const garbageAns = answers.is_garbage_or_setting;

  let kind = String(kindAns?.choice || '').toLowerCase();
  if (!VALID_KINDS.has(kind)) return null;

  const probs = kindAns?.probabilities || {};
  const confidence = typeof kindAns?.confidence === 'number' ? kindAns.confidence : null;
  const isRepeat = Boolean(typeof repAns?.noul === 'number' && repAns.noul >= 0.7);
  const garbageProb = typeof garbageAns?.noul === 'number' ? garbageAns.noul : 0;
  const isGarbage = garbageProb >= 0.65;

  // Calibrated anti-leak confidence gates
  if (isGarbage) {
    kind = 'live';
  } else if (kind === 'ad' && typeof probs.ad === 'number' && probs.ad < 0.70) {
    kind = 'live';
  } else if (kind === 'song' && typeof probs.song === 'number' && probs.song < 0.60) {
    kind = 'live';
  }

  return {
    kind,
    artist: '',
    title: '',
    isRepeat,
    artworkQuery: '',
    confidence,
    probabilities: probs,
    isGarbage,
    garbageProb,
    provider: 'gemini-decisions',
    model,
  };
}

async function callGeminiDecisionsModel(model, userPrompt, apiKey, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(DECISIONS_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: userPrompt,
        questions: {
          kind: {
            type: 'choice',
            criteria: {
              song: 'Actual music track / song title (may include artist name or film name).',
              show: 'DJ mix, continuous set, episode, or named radio program.',
              ad: 'Commercial advertisement, corporate sponsor, spot block, or business promo.',
              talk: 'News bulletin, weather, traffic, sports update, interview, or spoken talk segment.',
              live: 'Station slogan, ID, bumper, jingle, URL, encoder/technical setting, config dump, placeholder, or non-track metadata.',
            },
          },
          is_repeat: {
            type: 'noul',
            trueDescription: 'Indicates a rerun, replay, or (R) repeat broadcast.',
            falseDescription: 'Live or first-run broadcast.',
          },
          is_garbage_or_setting: {
            type: 'noul',
            trueDescription:
              'Contains technical encoder tags, stream settings, key=value config, JSON/XML/HTML, file paths/extensions, URLs, IP addresses, UUIDs, status placeholders (like NO META, DEFAULT, AUTO DJ, BUFFERING, SILENCE, N/A, NULL), or garbled non-title metadata.',
            falseDescription: 'Normal human-readable song, show, talk, or ad label.',
          },
        },
      }),
    });

    if (!res.ok) {
      const err = new Error(`Gemini Decisions HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    const parsed = parseDecisionResponse(json, model);
    if (!parsed) throw new Error('Invalid response from Gemini Decisions');
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function runGeminiDecisions(userPrompt, env, timeoutMs = 10000) {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  const primary = env.GEMINI_DECISIONS_MODEL || DEFAULT_DECISIONS_MODEL;
  const models = primary === 'gemini-decision-1' ? [primary] : [primary, 'gemini-decision-1'];

  let lastErr = null;
  for (const model of models) {
    try {
      return await callGeminiDecisionsModel(model, userPrompt, apiKey, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404) throw err;
    }
  }
  throw lastErr || new Error('Gemini Decisions failed');
}

export async function classifyWithAi(input, env = {}, timeoutMs = 10000) {
  const status = getAiStatus(env);
  const requested = ['auto', 'gemini-decisions', 'gemini', 'cloudflare'].includes(input.provider)
    ? input.provider
    : 'auto';
  const needsExtraction = Boolean(input.needsExtraction);
  const userPrompt = buildCompactUserPrompt(input);

  const order =
    requested === 'gemini-decisions'
      ? ['gemini-decisions']
      : requested === 'cloudflare'
        ? ['cloudflare']
        : requested === 'gemini'
          ? ['gemini-decisions', 'gemini']
          : ['gemini-decisions', 'cloudflare', 'gemini'];

  let lastError = 'No AI provider configured';

  for (const p of order) {
    if (p === 'gemini-decisions' && status.geminiDecisions.configured) {
      try {
        const dec = await runGeminiDecisions(userPrompt, env, timeoutMs);
        if (
          requested === 'auto' &&
          dec.kind === 'song' &&
          !dec.isGarbage &&
          needsExtraction
        ) {
          try {
            const gen = status.cloudflare.configured
              ? await runCloudflareAi(userPrompt, env, timeoutMs)
              : status.gemini.configured
                ? await runGeminiAi(userPrompt, env, timeoutMs)
                : null;
            if (gen) {
              return {
                ok: true,
                ...dec,
                artist: gen.artist || '',
                title: gen.title || '',
                artworkQuery: gen.artworkQuery || '',
              };
            }
          } catch {
            // Keep calibrated Decisions result even if best-effort extraction fails
          }
        }
        return { ok: true, ...dec };
      } catch (err) {
        lastError = err?.message || 'Gemini Decisions failed';
      }
    } else if (p === 'cloudflare' && status.cloudflare.configured) {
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
