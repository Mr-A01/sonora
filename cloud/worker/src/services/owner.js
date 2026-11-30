/**
 * Owner allowlist for the Telegram bot. TELEGRAM_OWNER_IDS is a
 * comma-separated list of numeric Telegram user ids, read at request time
 * (never cached across requests, so rotation takes effect immediately).
 *
 * Fail-closed by design: an unset, empty, or malformed value means NOBODY
 * is an owner. DM ingestion and draft callbacks are refused for everyone
 * in that case. There is deliberately no default owner.
 */

export class OwnerConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OwnerConfigError';
  }
}

/** Parses TELEGRAM_OWNER_IDS. Throws OwnerConfigError on a malformed value. */
export function parseOwnerIds(env) {
  const raw = String(env?.TELEGRAM_OWNER_IDS ?? '').trim();
  if (!raw) return [];
  const ids = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (!value) continue;
    if (!/^-?\d+$/.test(value)) {
      throw new OwnerConfigError(
        'TELEGRAM_OWNER_IDS must be a comma-separated list of numeric Telegram user ids'
      );
    }
    ids.push(value);
  }
  return [...new Set(ids)];
}

/**
 * Test/startup-visible validation. Returns { ok, ids, error }: `ok` is
 * false when the allowlist is unset/empty (fail closed) or malformed.
 * The offending value is never echoed back.
 */
export function validateOwnerConfig(env) {
  try {
    const ids = parseOwnerIds(env);
    if (!ids.length) {
      return {
        ok: false,
        ids: [],
        error:
          'TELEGRAM_OWNER_IDS is not configured: DM ingestion and draft callbacks are disabled (fail closed)',
      };
    }
    return { ok: true, ids, error: null };
  } catch (err) {
    return { ok: false, ids: [], error: err.message };
  }
}

export function ownerIdsConfigured(env) {
  return validateOwnerConfig(env).ok;
}

/** True only when the allowlist is valid and contains this user id. Never throws. */
export function isOwner(env, userId) {
  if (userId == null) return false;
  try {
    const ids = parseOwnerIds(env);
    return ids.length > 0 && ids.includes(String(userId));
  } catch {
    return false;
  }
}
