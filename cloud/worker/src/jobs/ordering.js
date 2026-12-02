/**
 * Per-owner sequential draft processing.
 *
 * Each draft gets a durable owner_sequence at creation (see
 * assignOwnerSequence in routes/telegram.js). A draft may only be
 * processed when no earlier draft from the same owner is still
 * unfinished ('received', 'downloading', or 'processing'). Failed
 * drafts do NOT block: they are terminal-or-retryable via an explicit
 * Retry from /queue, and blocking on them would stall every later
 * draft behind a draft the owner has not chosen to retry.
 */
export async function earlierUnfinishedDraft(db, draft) {
  if (draft == null || draft.owner_sequence == null) return null;
  return db
    .prepare(
      `SELECT * FROM drafts
       WHERE owner_id = ? AND owner_sequence < ? AND status IN ('received', 'downloading', 'processing')
       ORDER BY owner_sequence ASC LIMIT 1`
    )
    .bind(String(draft.owner_id), draft.owner_sequence)
    .first();
}

/** Atomically allocates the next sequence number for an owner. */
export async function assignOwnerSequence(db, ownerId) {
  const owner = String(ownerId);
  await db
    .prepare('INSERT OR IGNORE INTO owner_sequences (owner_id, last_sequence) VALUES (?, 0)')
    .bind(owner)
    .run();
  const row = await db
    .prepare('UPDATE owner_sequences SET last_sequence = last_sequence + 1 WHERE owner_id = ? RETURNING last_sequence')
    .bind(owner)
    .first();
  return row.last_sequence;
}
