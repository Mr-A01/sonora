/**
 * Workers AI model IDs and the centralized AI budget for metadata cleanup.
 * Verify model IDs against the live catalog before changing.
 *
 * Budget note: the free Workers AI Neurons allocation is finite — it is
 * not unlimited free inference. When it is exhausted (or the provider
 * is rate-limited, at capacity, or slow), metadata cleanup falls back
 * deterministically to the input values and the import continues; the
 * failure is recorded only as a `skipped` reason, never with private
 * content. No new secrets or environment variables are involved: the
 * Workers AI binding (env.AI) stays the only AI access, and
 * env.METADATA_MODEL remains an override-only escape hatch.
 */
export const DEFAULT_METADATA_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

/** Exactly one env.AI.run call per import, enforced by construction: no retry loop. */
export const AI_MAX_CALLS_PER_IMPORT = 1;

/**
 * Bounded output: 512 tokens is ample for six short metadata fields
 * returned as one small JSON object, and bounds cost and latency.
 */
export const AI_MAX_TOKENS = 512;

/** Bounded wait for a single inference call; on expiry the caller falls back deterministically. */
export const AI_TIMEOUT_MS = 20_000;

/** Bounded input: each filename/caption/context string sent to the model is truncated to this many characters. */
export const AI_MAX_CONTEXT_CHARS = 500;

/** Truncate a context string to the input budget (code-point safe); non-strings become ''. */
export function truncateAiContext(value, max = AI_MAX_CONTEXT_CHARS) {
  if (typeof value !== 'string') return '';
  return [...value].slice(0, max).join('');
}

function errorStatus(error) {
  return error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.error?.status ?? null;
}

function errorCode(error) {
  return error?.code ?? error?.errorCode ?? error?.response?.code ?? error?.error?.code ?? null;
}

function errorMessage(error) {
  if (typeof error === 'string') return error;
  return error?.message ?? error?.error?.message ?? (typeof error?.error === 'string' ? error.error : '') ?? '';
}

/**
 * Classify a Workers AI failure into a `skipped` reason without
 * logging or returning any private content: only the error's status,
 * code, and (pattern-matched) message shape are inspected, and only
 * the reason string leaves this function. Order matters: capacity
 * (3040) is checked before quota because its live message
 * ("Capacity temporarily exceeded") contains "exceeded", and
 * rate-limit (429) is checked before quota for the same reason.
 *
 * - 'timeout': the bounded timer fired (or the provider reported a timeout).
 * - 'capacity_unavailable': error 3040 / "capacity" — the model is
 *   temporarily at capacity, distinct from quota exhaustion.
 * - 'rate_limit': HTTP 429 / rate-limit phrasing.
 * - 'quota_exhausted': daily quota / Neurons / quota / exceeded phrasing.
 * - 'provider_error': everything else.
 */
export function classifyAiError(error) {
  const status = errorStatus(error);
  const code = errorCode(error);
  const name = typeof error?.name === 'string' ? error.name : '';
  const message = errorMessage(error);
  const haystack = `${String(code ?? '').toLowerCase()} ${String(message).toLowerCase()}`;
  const numericStatus = Number(status);
  const numericCode = Number(code);

  if (code === 'AI_TIMEOUT' || name === 'AiTimeoutError' || haystack.includes('timed out') || haystack.includes('timeout')) {
    return 'timeout';
  }
  if (numericStatus === 3040 || numericCode === 3040 || haystack.includes('3040') || haystack.includes('capacity')) {
    return 'capacity_unavailable';
  }
  if (numericStatus === 429 || numericCode === 429 || haystack.includes('rate limit') || haystack.includes('rate_limit') || haystack.includes('too many requests')) {
    return 'rate_limit';
  }
  if (haystack.includes('quota') || haystack.includes('neurons') || haystack.includes('exceeded')) {
    return 'quota_exhausted';
  }
  return 'provider_error';
}
