/**
 * Structured error recording. error_log.code is the machine-readable
 * code; category remains for compatibility with older rows/callers.
 * Recording an error must never throw into a job/webhook path: callers
 * wrap recordError in best-effort handling where a failure to log must
 * not fail the work itself (see draftImport notify/record helpers).
 */
import { nowIso } from '../lib/ids.js';

export const ERROR_CODES = {
  telegram_download_failed: { retryable: true },
  dropbox_auth_failed: { retryable: false },
  dropbox_upload_failed: { retryable: true },
  ai_metadata_failed: { retryable: true },
  metadata_validation_failed: { retryable: false },
  queue_claim_conflict: { retryable: true },
  track_publish_failed: { retryable: false },
};

export async function recordError(db, { code, category, stage = null, trackId = null, message }) {
  const known = ERROR_CODES[code];
  const rowCategory = category || code || 'error';
  const text = String(message ?? code ?? 'error').slice(0, 800);
  try {
    await db
      .prepare('INSERT INTO error_log (id, code, category, stage, track_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), code ?? null, rowCategory, stage, trackId, text, nowIso())
      .run();
  } catch {
    // Fallback for databases that predate migration 0005 (no code
    // column): the error must still be recorded, without the code.
    await db
      .prepare('INSERT INTO error_log (id, category, stage, track_id, message) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), rowCategory, stage, trackId, text)
      .run();
  }
  return { code: code ?? null, retryable: known?.retryable ?? false };
}
