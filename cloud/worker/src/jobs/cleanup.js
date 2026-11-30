/** Deletion: remove from the public catalog immediately, clean up in the background. */
import { nowIso } from '../lib/ids.js';
import { storedObjectsForTrack, markObjectDeleted } from '../services/storage.js';
import { deleteFile } from '../services/dropbox.js';

async function logError(db, { category, trackId, message }) {
  await db
    .prepare('INSERT INTO error_log (id, category, stage, track_id, message) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), category, 'delete', trackId, String(message).slice(0, 500))
    .run();
}

/** Idempotent: flips status to 'deleting' first so the manifest drops it immediately. */
export async function markDeleted(env, trackId) {
  const db = env.DB;
  const row = await db
    .prepare(`UPDATE tracks SET status='deleting', deleted_at=?, updated_at=? WHERE id=? AND status != 'deleted' RETURNING id`)
    .bind(nowIso(), nowIso(), trackId)
    .first();
  return Boolean(row);
}

/**
 * Delete every stored Dropbox object for the track (audio + cover, each at
 * its own per-track path, so no shared-object reference counting is needed).
 * An object whose account is missing or disconnected is left in Dropbox:
 * disconnecting an account must not delete its files, and a revoked token
 * cannot delete them anyway. That case is logged, not treated as a failure.
 */
export async function cleanupTrack(env, trackId) {
  const db = env.DB;
  const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
  if (!track) return { ok: true, skipped: 'missing' };

  const failures = [];
  const deletedPaths = new Set();

  async function deletePath(accountId, path, label) {
    if (!path || deletedPaths.has(path)) return;
    deletedPaths.add(path);
    const account = accountId
      ? await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first()
      : null;
    if (!account || !account.enabled) {
      await logError(db, {
        category: 'dropbox_delete_skipped',
        trackId,
        message: `storage account ${accountId || 'none'} is missing or disconnected; Dropbox file left in place: ${path}`,
      });
      await markObjectDeleted(db, { trackId, objectKey: path });
      return;
    }
    try {
      await deleteFile(db, env, account, path);
      await markObjectDeleted(db, { trackId, objectKey: path });
    } catch (err) {
      failures.push(`dropbox ${label}: ${err.message}`);
      await logError(db, { category: 'dropbox_delete', trackId, message: err.message });
    }
  }

  const objects = await storedObjectsForTrack(db, trackId);
  for (const obj of objects) {
    if (obj.state !== 'stored') continue;
    await deletePath(obj.dropbox_account_id, obj.object_key, obj.object_type);
  }

  // Fallback for paths recorded only on the track row (no pool row).
  await deletePath(track.dropbox_account_id, track.dropbox_path, 'audio');
  await deletePath(track.dropbox_cover_account_id, track.dropbox_cover_path, 'cover');

  if (failures.length) {
    await db
      .prepare(`UPDATE tracks SET status='deleting', error=?, updated_at=? WHERE id=?`)
      .bind(`cleanup_failed: ${failures.join('; ')}`.slice(0, 500), nowIso(), trackId)
      .run();
    return { ok: false, failures };
  }

  await db
    .prepare(`UPDATE tracks SET status='deleted', error=NULL, updated_at=? WHERE id=?`)
    .bind(nowIso(), trackId)
    .run();
  return { ok: true };
}

export async function retryCleanup(env) {
  const { results } = await env.DB.prepare(`SELECT id FROM tracks WHERE status='deleting' LIMIT 50`).all();
  const outcomes = [];
  for (const row of results || []) {
    outcomes.push({ trackId: row.id, ...(await cleanupTrack(env, row.id)) });
  }
  return outcomes;
}
