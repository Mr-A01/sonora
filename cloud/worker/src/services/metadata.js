/**
 * Metadata resolution and Workers AI cleanup.
 *
 * Deterministic sources first (tags, Telegram, filename). The model
 * only cleans/normalizes values that already exist or conservatively
 * suggests missing ones — it never invents a release year: an AI year
 * is accepted only when the same four-digit year appears in the
 * filename/caption context supplied by the caller (evidence), never
 * from the model alone. AI failure never fails an import.
 */
import {
  DEFAULT_METADATA_MODEL,
  AI_MAX_TOKENS,
  AI_TIMEOUT_MS,
  truncateAiContext,
  classifyAiError,
} from './ai.js';

export const META_FIELDS = ['title', 'artist', 'album', 'year', 'genre', 'language'];

const MAX_LENGTHS = { title: 200, artist: 200, album: 200, genre: 80, language: 80 };
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function cleanMetadataValue(field, value) {
  if (typeof value !== 'string') return null;
  if (CONTROL_CHARS.test(value)) return null;
  const t = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const max = MAX_LENGTHS[field] || 200;
  return [...t].length > max ? null : t;
}

export function validateYear(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n)) return null;
  const current = new Date().getUTCFullYear();
  if (n < 1900 || n > current) return null;
  return n;
}

function clean(value, max = 300) {
  if (typeof value !== 'string') return null;
  if (CONTROL_CHARS.test(value)) return null;
  const t = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

export function resolveMetadata({ tags = {}, telegram = {}, filename = {}, existing = {} }) {
  const out = {};
  const origin = {};
  for (const field of META_FIELDS) {
    const candidates = [
      ['manual', existing[field]],
      ['tag', tags[field]],
      ['telegram', telegram[field]],
      ['filename', filename[field]],
    ];
    for (const [source, value] of candidates) {
      if (field === 'year') {
        const year = validateYear(value);
        if (year != null) {
          out.year = year;
          origin.year = source;
          break;
        }
        continue;
      }
      const normalized = clean(value, MAX_LENGTHS[field] || 200);
      if (normalized) {
        out[field] = normalized;
        origin[field] = source;
        break;
      }
    }
  }
  return { values: out, origin };
}

export function missingFields(values) {
  return META_FIELDS.filter((f) => values[f] == null);
}

/**
 * Validates model output field-by-field. Anything unverifiable is
 * dropped, not guessed. String fields enforce the per-field length
 * caps and reject control characters; the year enforces its range.
 */
export function validateAiMetadata(raw, { allowedFields }) {
  const parsed = typeof raw === 'string' ? safeParse(raw) : raw;
  if (!parsed || typeof parsed !== 'object') return {};
  const result = {};
  for (const field of allowedFields) {
    const value = parsed[field];
    if (value == null) continue;
    if (field === 'year') {
      const year = validateYear(value);
      if (year != null) result.year = year;
      continue;
    }
    const normalized = cleanMetadataValue(field, value);
    if (normalized) result[field] = normalized;
  }
  return result;
}

export function safeParse(text) {
  if (typeof text !== 'string') return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Sends ALL current values plus filename/caption context to the model
 * and asks it to clean/normalize every field and conservatively
 * suggest missing ones. Persian/Unicode is preserved. Returns
 * { values, origin } where origin is 'ai' exactly for fields the model
 * changed or suggested, and the input origin otherwise; on AI failure
 * or invalid output returns { values, origin, skipped } with the
 * original values preserved.
 *
 * Budget (see services/ai.js): exactly ONE env.AI.run call per import
 * (no retry loop), max_tokens AI_MAX_TOKENS, input strings truncated
 * to the context cap, and a bounded AI_TIMEOUT_MS timer. The prompt
 * contains only text metadata — never audio bytes. This runs only in
 * the background queue job (processDraft); it is never called from
 * the webhook. `options.timeoutMs` exists only so tests can inject a
 * small budget; production callers omit it and get AI_TIMEOUT_MS.
 * Timeout, rate-limit, quota, and capacity failures never throw:
 * they return a precise `skipped` reason and deterministic values.
 */
export async function cleanMetadataWithAi(env, values, context = {}, options = {}) {
  const input = { ...(values || {}) };
  const inputOrigin = { ...(context.origin || {}) };
  if (!env?.AI) return { values: input, origin: inputOrigin, skipped: 'ai_unavailable' };

  const model = env.METADATA_MODEL || DEFAULT_METADATA_MODEL;
  const opts = options || {};
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : AI_TIMEOUT_MS;
  const filename = truncateAiContext(context.filename);
  const caption = truncateAiContext(context.caption);
  // Bound the values sent to the model; the returned `input` above is
  // untouched, so a truncated prompt can never truncate stored values.
  const promptValues = {};
  for (const [field, value] of Object.entries(input)) {
    promptValues[field] = typeof value === 'string' ? truncateAiContext(value) : value;
  }
  const prompt = [
    'Clean and normalize the music metadata below. Reply with JSON only: {"title"?:string,"artist"?:string,"album"?:string,"year"?:number,"genre"?:string,"language"?:string}.',
    'Rules: preserve Persian script and Unicode exactly; normalize whitespace and punctuation; do not translate; do not invent a release year — omit year unless it is clearly evidenced by the filename or caption context; omit any field you are not confident about.',
    `Current values: ${JSON.stringify(promptValues)}`,
    `Filename: ${filename}`,
    `Caption: ${caption}`,
  ].join('\n');

  let response;
  try {
    // One call only (AI_MAX_CALLS_PER_IMPORT = 1): no retry loop, so a
    // quota/capacity/rate-limit failure cannot amplify usage.
    const runPromise = env.AI.run(model, {
      messages: [
        { role: 'system', content: 'You clean music metadata. Output JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.1,
      max_tokens: AI_MAX_TOKENS,
    });
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Workers AI request timed out');
        err.code = 'AI_TIMEOUT';
        err.name = 'AiTimeoutError';
        reject(err);
      }, timeoutMs);
    });
    try {
      response = await Promise.race([runPromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return { values: input, origin: inputOrigin, skipped: classifyAiError(err) };
  }

  // A returned (non-thrown) provider error payload is classified the
  // same way as a thrown one; no private content is logged or returned.
  if (response && typeof response === 'object' && response.error != null) {
    return { values: input, origin: inputOrigin, skipped: classifyAiError(response.error) };
  }

  const content = response?.choices?.[0]?.message?.content ?? response?.response ?? '';
  const validated = validateAiMetadata(content, { allowedFields: META_FIELDS });
  if (!Object.keys(validated).length && content) {
    const parsed = safeParse(content);
    if (parsed === null) return { values: input, origin: inputOrigin, skipped: 'invalid_output' };
  }

  const evidence = `${filename} ${caption}`;
  const merged = { ...input };
  const origin = { ...inputOrigin };
  for (const [field, value] of Object.entries(validated)) {
    if (field === 'year' && input.year == null) {
      // Never invent a year: accept an AI year only when the same year
      // is evidenced in the filename/caption context.
      if (!new RegExp(`\\b${value}\\b`).test(evidence)) continue;
    }
    if (merged[field] !== value) {
      merged[field] = value;
      origin[field] = 'ai';
    }
  }
  return { values: merged, origin };
}
