/**
 * Draft persistence. D1 is the source of truth for draft state.
 *
 * Every transition is a single UPDATE guarded by the expected current
 * states, in the same style as the jobs table: a transition from an
 * unexpected state is a no-op that returns the current row instead of
 * throwing, so at-least-once queue delivery and double-tapped callbacks
 * can never duplicate work or resurrect a finished draft.
 */
import { nowIso } from '../lib/ids.js';

export const DRAFT_STATUSES = [
  'received',
  'downloading',
  'processing',
  'awaiting_review',
  'approved',
  'publishing',
  'published',
  'failed',
  'discarded',
];

/** Columns updateDraftFields may write. Anything else is a programming error. */
const MUTABLE_COLUMNS = new Set([
  'telegram_file_id',
  'metadata_json',
  'lyrics',
  'failure_reason',
  'pending_edit',
  'preview_message_id',
  'attempts',
  'owner_sequence',
]);

export async function getDraft(db, id) {
  return db.prepare('SELECT * FROM drafts WHERE id = ?').bind(id).first();
}

export async function getDraftBySourceMessage(db, chatId, messageId) {
  return db
    .prepare('SELECT * FROM drafts WHERE telegram_chat_id = ? AND telegram_message_id = ?')
    .bind(String(chatId), messageId)
    .first();
}

/** The draft in this chat currently awaiting an owner's reply value, if any. */
export async function getPendingEditDraft(db, chatId, ownerId) {
  return db
    .prepare(
      `SELECT * FROM drafts
       WHERE telegram_chat_id = ? AND owner_id = ? AND pending_edit IS NOT NULL
         AND status = 'awaiting_review'
       ORDER BY updated_at DESC LIMIT 1`
    )
    .bind(String(chatId), String(ownerId))
    .first();
}

export const DRAFT_SOURCES = ['telegram_dm'];

export async function createDraft(db, { id, ownerId, fileId, chatId, messageId, idempotencyKey, source = 'telegram_dm', ownerSequence = null }) {
  // Only Telegram DM drafts may be created. Legacy 'direct_upload'
  // rows may exist in D1 (schema CHECK unchanged), but no code path
  // creates them anymore; anything else is rejected here.
  if (source !== 'telegram_dm') throw new Error(`unknown draft source: ${source}`);
  const row = await db
    .prepare(
      `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, idempotency_key, owner_sequence)
       VALUES (?, ?, ?, ?, ?, ?, 'received', ?, ?)
       RETURNING *`
    )
    .bind(id, String(ownerId), fileId ?? null, chatId != null ? String(chatId) : null, messageId ?? null, source, idempotencyKey, ownerSequence)
    .first();
  return row;
}

/**
 * Atomic guarded transition. Returns { draft, transitioned }: `transitioned`
 * is false when the draft was in an unexpected state (no-op) or is missing
 * (draft is null). Callers must re-read the returned row; they must never
 * assume the transition happened.
 */
export async function transitionDraft(db, id, fromStates, toState, extra = {}) {
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [toState, nowIso()];
  if (extra.metadataJson !== undefined) {
    sets.push('metadata_json = ?');
    params.push(extra.metadataJson);
  }
  if (extra.failureReason !== undefined) {
    sets.push('failure_reason = ?');
    params.push(extra.failureReason);
  }
  if (extra.pendingEdit !== undefined) {
    sets.push('pending_edit = ?');
    params.push(extra.pendingEdit);
  }
  if (extra.previewMessageId !== undefined) {
    sets.push('preview_message_id = ?');
    params.push(extra.previewMessageId);
  }
  if (extra.incrementAttempts) {
    sets.push('attempts = attempts + 1');
  }
  if (extra.lyrics !== undefined) {
    sets.push('lyrics = ?');
    params.push(extra.lyrics);
  }
  const placeholders = fromStates.map(() => '?').join(',');
  const row = await db
    .prepare(`UPDATE drafts SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders}) RETURNING *`)
    .bind(...params, id, ...fromStates)
    .first();
  if (row) return { draft: row, transitioned: true };
  const current = await getDraft(db, id);
  return { draft: current, transitioned: false };
}

/** Writes allowlisted mutable columns (plus updated_at) for one draft. */
export async function updateDraftFields(db, id, fields) {
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!MUTABLE_COLUMNS.has(key)) throw new Error(`draft column is not writable: ${key}`);
    sets.push(`${key} = ?`);
    params.push(value);
  }
  if (!sets.length) return getDraft(db, id);
  sets.push('updated_at = ?');
  params.push(nowIso());
  const row = await db
    .prepare(`UPDATE drafts SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...params, id)
    .first();
  return row;
}
