/**
 * Dropbox + D1 storage coordination. Dropbox is the only persistent file
 * storage; D1 (track_storage) is the account-aware pool record for every
 * object: track, type, account, path, size, content type, hash, and state.
 * No cross-service transaction exists, so every step is recorded with an
 * idempotency key and re-runs are safe.
 */
import { nowIso } from '../lib/ids.js';

export const STORAGE_STATES = ['pending', 'uploading', 'stored', 'failed', 'deleted'];

/** Only 'dropbox' is a valid provider now; anything else is a programming error. */
function assertDropboxProvider(provider) {
  if (provider !== 'dropbox') throw new Error(`unknown storage provider: ${provider}`);
}

export async function beginOperation(
  db,
  { trackId, provider = 'dropbox', objectKey, objectType = 'audio', accountId = null, contentType = null }
) {
  assertDropboxProvider(provider);
  const idempotencyKey = `${trackId}:${provider}:${objectKey}`;
  await db
    .prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, content_type, state, idempotency_key, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?)
       ON CONFLICT (track_id, provider, object_key) DO UPDATE SET
         state = CASE WHEN track_storage.state = 'stored' THEN 'stored' ELSE 'uploading' END,
         object_type = excluded.object_type,
         dropbox_account_id = excluded.dropbox_account_id,
         content_type = excluded.content_type,
         updated_at = excluded.updated_at`
    )
    .bind(trackId, provider, objectKey, objectType, accountId, contentType, idempotencyKey, nowIso())
    .run();
  return idempotencyKey;
}

export async function completeOperation(db, { trackId, provider = 'dropbox', objectKey, sizeBytes, checksum }) {
  assertDropboxProvider(provider);
  await db
    .prepare(
      `UPDATE track_storage SET state='stored', size_bytes=?, checksum=?, last_error=NULL, updated_at=?
       WHERE track_id=? AND provider=? AND object_key=?`
    )
    .bind(sizeBytes ?? null, checksum ?? null, nowIso(), trackId, provider, objectKey)
    .run();
}

export async function failOperation(db, { trackId, provider = 'dropbox', objectKey, error }) {
  assertDropboxProvider(provider);
  await db
    .prepare(
      `UPDATE track_storage SET state='failed', last_error=?, updated_at=?
       WHERE track_id=? AND provider=? AND object_key=?`
    )
    .bind(String(error).slice(0, 500), nowIso(), trackId, provider, objectKey)
    .run();
}

/** True only when every required object type reached 'stored'. */
export async function allStored(db, trackId, requiredObjectTypes) {
  const { results } = await db
    .prepare('SELECT object_type, state FROM track_storage WHERE track_id = ? AND provider = ?')
    .bind(trackId, 'dropbox')
    .all();
  const states = new Map();
  for (const r of results || []) {
    if (r.state === 'stored') states.set(r.object_type, 'stored');
    else if (!states.has(r.object_type)) states.set(r.object_type, r.state);
  }
  return requiredObjectTypes.every((t) => states.get(t) === 'stored');
}

/** Record (or refresh) one Dropbox object in the D1 pool, idempotently. */
export async function recordDropboxObject(
  db,
  { trackId, objectType, accountId, path, sizeBytes = null, checksum = null, contentType = null, state = 'stored' }
) {
  const idempotencyKey = `${trackId}:dropbox:${path}`;
  await db
    .prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, content_type, state, size_bytes, checksum, idempotency_key, updated_at)
       VALUES (?, 'dropbox', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (track_id, provider, object_key) DO UPDATE SET
         object_type = excluded.object_type,
         dropbox_account_id = excluded.dropbox_account_id,
         content_type = excluded.content_type,
         state = excluded.state,
         size_bytes = excluded.size_bytes,
         checksum = excluded.checksum,
         updated_at = excluded.updated_at`
    )
    .bind(trackId, path, objectType, accountId, contentType, state, sizeBytes, checksum, idempotencyKey, nowIso())
    .run();
  return idempotencyKey;
}

/** Every Dropbox object recorded for a track, audio first. */
export async function storedObjectsForTrack(db, trackId) {
  const { results } = await db
    .prepare(
      `SELECT track_id, provider, object_key, object_type, dropbox_account_id, content_type, state, size_bytes, checksum, idempotency_key, last_error, updated_at
       FROM track_storage WHERE track_id = ? AND provider = 'dropbox'
       ORDER BY object_type ASC, object_key ASC`
    )
    .bind(trackId)
    .all();
  return results || [];
}

export async function markObjectDeleted(db, { trackId, objectKey }) {
  await db
    .prepare(`UPDATE track_storage SET state='deleted', updated_at=? WHERE track_id=? AND provider='dropbox' AND object_key=?`)
    .bind(nowIso(), trackId, objectKey)
    .run();
}
