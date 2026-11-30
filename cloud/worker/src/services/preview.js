/**
 * Signed draft-preview URLs for the owning Telegram user.
 *
 * The bot cannot stream audio through Telegram itself for a preview the
 * owner can seek through, so the preview message carries a short-lived
 * signed URL. No new secret is required: the HMAC key is domain-
 * separated from the webhook secret,
 *   key = SHA-256(TELEGRAM_WEBHOOK_SECRET + ':preview'),
 * and the signature covers `draftId:ownerId:exp` where ownerId is the
 * draft's owner_id read from D1 at verification time — never a
 * client-supplied value. Verification failures, expired links,
 * published/discarded drafts, and direct-upload (admin-only) drafts
 * all answer the same generic 404, so a forged link leaks nothing
 * about which drafts exist.
 *
 * Links live at most one hour. When PUBLIC_WORKER_URL is not yet a
 * valid deployed origin, createDraftPreviewUrl returns a relative
 * path (the caller that sends it to Telegram must only use absolute
 * URLs — see src/jobs/draftImport.js); the signature itself is
 * origin-independent, so the same link works once the origin is set.
 */
import { timingSafeEqual } from '../lib/crypto.js';
import { validatePublicWorkerUrl } from '../lib/origin.js';

export const PREVIEW_URL_TTL_SECONDS = 3600;

const enc = new TextEncoder();

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function signingKey(env) {
  const secret = env?.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) throw new Error('TELEGRAM_WEBHOOK_SECRET is not configured: signed preview URLs cannot be issued');
  const derived = await crypto.subtle.digest('SHA-256', enc.encode(`${secret}:preview`));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function payload(draftId, ownerId, exp) {
  return `${draftId}:${ownerId}:${exp}`;
}

/** HMAC-SHA256 hex signature for an arbitrary owner id (used by tests to forge wrong-owner links). */
export async function signDraftPreview(env, draftId, ownerId, exp) {
  const key = await signingKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload(String(draftId), String(ownerId), exp)));
  return hex(sig);
}

/**
 * Builds the signed preview URL for a draft. `draft` is a D1 draft row
 * (or any object with `id` and `owner_id`). Direct-upload drafts are
 * admin-only and never get a Telegram signed URL. `nowSeconds` exists
 * only so tests can pin the expiry without waiting.
 */
export async function createDraftPreviewUrl(env, draft, ownerId, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const draftId = draft?.id;
  if (!draftId) throw new Error('a draft id is required to create a preview URL');
  if (draft.source === 'direct_upload') {
    throw new Error('direct-upload drafts are admin-only and have no Telegram preview URL');
  }
  const owner = String(ownerId ?? draft.owner_id);
  if (!owner) throw new Error('a draft owner id is required to create a preview URL');
  const exp = nowSeconds + PREVIEW_URL_TTL_SECONDS;
  const sig = await signDraftPreview(env, draftId, owner, exp);
  const path = `/api/preview/${draftId}?exp=${exp}&sig=${sig}`;
  let origin = '';
  try {
    origin = validatePublicWorkerUrl(env);
  } catch {
    // Relative path: usable only from the Worker origin itself. Callers
    // that send the link to Telegram must require an absolute URL.
  }
  return `${origin}${path}`;
}

/**
 * Verifies a signed preview request against the draft row from D1.
 * Returns false for every failure mode (missing/expired/tampered
 * signature, wrong owner, unusable expiry, missing secret): callers
 * answer 404 without distinguishing them.
 */
export async function verifyDraftPreviewUrl(env, draft, { exp, sig, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!draft || !exp || !sig) return false;
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  const expNum = Number(exp);
  if (!Number.isInteger(expNum) || expNum <= nowSeconds) return false;
  if (expNum - nowSeconds > PREVIEW_URL_TTL_SECONDS) return false;
  let expected;
  try {
    expected = await signDraftPreview(env, draft.id, draft.owner_id, expNum);
  } catch {
    return false;
  }
  return timingSafeEqual(expected, sig.toLowerCase());
}
