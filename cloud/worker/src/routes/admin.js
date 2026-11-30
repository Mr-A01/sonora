/** Admin API. Every handler validates session + role; mutations also require CSRF. */
import { json, fail, readJson, isAllowedOrigin } from '../lib/http.js';
import { requireAdmin, verifyLogin, revokeSession, clearCookieHeaders, bootstrapAdmin, sessionResponse } from '../lib/auth.js';
import { nowIso, secondsToDisplay, dropboxAudioPath } from '../lib/ids.js';
import { enqueueJob } from '../db/jobs.js';
import { getDraft, createDraft, transitionDraft, updateDraftFields } from '../db/drafts.js';
import { beginOperation, completeOperation, failOperation } from '../services/storage.js';
import { detectAudioExtension, audioContentType } from '../services/audio.js';
import { markDeleted, cleanupTrack } from '../jobs/cleanup.js';
import { importTrack } from '../jobs/import.js';
import { publishDraft, discardDraft } from '../jobs/draftImport.js';
import { checkAccount, authorizeUrl, exchangeCode, storeAccount, dropboxRedirectUri, pickAccount, uploadViaSession, MAX_DIRECT_UPLOAD_BYTES, DropboxError } from '../services/dropbox.js';
import { validateEdit, parseDraftMetadata } from '../services/drafts.js';
import { telegram } from '../services/telegram.js';
import { registerWebhook } from './telegram.js';
import { healthReport } from './health.js';
import { streamStoredObject } from './media.js';
import { storedObjectsForTrack } from '../services/storage.js';

const EDITABLE = ['title', 'artist', 'album', 'year', 'genre', 'language', 'duration_seconds'];
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Validates one admin track-edit value with the same rules as the Telegram
 * owner-edit flow: NFC normalization, per-field length limits, the
 * 1900–2100 year range, and control-character rejection. Overlong values
 * are rejected, never silently truncated. `language` and
 * `duration_seconds` follow the same shape (they have no Telegram
 * counterpart). Returns { ok: true, value } or { ok: false, error }.
 */
export function validateAdminEdit(field, rawValue) {
  if (['title', 'artist', 'album', 'year', 'genre'].includes(field)) {
    // validateEdit accepts the year as text; the admin UI sends numbers.
    // A null year clears the field, matching the Telegram edit flow.
    if (field === 'year' && rawValue === null) return { ok: true, value: null };
    const text = field === 'year' && typeof rawValue === 'number' ? String(rawValue) : rawValue;
    return validateEdit(field, text);
  }
  if (field === 'language') {
    if (typeof rawValue !== 'string') return { ok: false, error: 'language must be a string' };
    if (CONTROL_CHARS.test(rawValue)) return { ok: false, error: 'language contains control characters' };
    const value = rawValue.normalize('NFC').trim();
    if ([...value].length > 80) return { ok: false, error: 'language must be at most 80 characters' };
    return { ok: true, value: value === '' ? null : value };
  }
  if (field === 'duration_seconds') {
    if (rawValue === null) return { ok: true, value: null };
    if (!Number.isInteger(rawValue) || rawValue < 0) {
      return { ok: false, error: 'duration_seconds must be a non-negative integer or null' };
    }
    return { ok: true, value: rawValue };
  }
  return { ok: false, error: 'unknown field' };
}

/** Thrown when a request body exceeds the direct-upload cap mid-stream. */
export class PayloadTooLargeError extends Error {
  constructor(bytesRead) {
    super(`request body exceeded the ${MAX_DIRECT_UPLOAD_BYTES}-byte direct-upload limit after ${bytesRead} bytes`);
    this.name = 'PayloadTooLargeError';
    this.bytesRead = bytesRead;
  }
}

/**
 * Yields a request body's chunks, failing fast the moment more than
 * `maxBytes` have been read — the rest of the body is never consumed.
 * The reader is cancelled on every exit path (cap, error, or early
 * return), so an oversized upload cannot keep streaming into the
 * Worker. Never buffers: chunks are yielded as they arrive.
 */
export async function* cappedBodyChunks(request, maxBytes) {
  const body = request.body;
  if (!body) return;
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || []);
      total += chunk.length;
      if (total > maxBytes) throw new PayloadTooLargeError(total);
      yield chunk;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Reader already closed or errored.
    }
  }
}

function decodeHeaderValue(raw) {
  if (raw == null) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseUploadFilename(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC').trim();
  if (!name || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') return null;
  return name;
}

function audit(db, adminId, action, target, detail = null) {
  return db
    .prepare('INSERT INTO audit_log (id, admin_id, action, target, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), adminId, action, target, detail ? JSON.stringify(detail) : null)
    .run();
}

export async function handleAdmin(request, env, path, method) {
  const db = env.DB;

  if (path === '/api/admin/bootstrap' && method === 'POST') {
    if (!env.ADMIN_BOOTSTRAP_TOKEN) return fail(503, 'disabled', 'bootstrap disabled: ADMIN_BOOTSTRAP_TOKEN not set');
    const body = await readJson(request);
    const header = request.headers.get('x-bootstrap-token');
    if (!header || header !== env.ADMIN_BOOTSTRAP_TOKEN) return fail(403, 'forbidden', 'invalid bootstrap token');
    const result = await bootstrapAdmin(db, env, { username: body.username, password: body.password });
    if (!result.ok) return fail(400, 'bootstrap_failed', result.error);
    return json({ ok: true });
  }

  if (path === '/api/admin/login' && method === 'POST') {
    if (!isAllowedOrigin(request, env)) return fail(403, 'origin_not_allowed', 'origin is not allowlisted');
    const body = await readJson(request);
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const result = await verifyLogin(db, env, { username: body.username, password: body.password, ip });
    if (!result.ok) return fail(result.status, result.error, 'login failed');
    return json(
      { ok: true, csrfToken: result.csrfToken },
      { headers: { 'set-cookie': result.headers } }
    );
  }

  if (path === '/api/admin/logout' && method === 'POST') {
    const guard = await requireAdmin(db, request, { mutating: true });
    if (guard.error) return guard.error;
    await revokeSession(db, request);
    return json({ ok: true }, { headers: { 'set-cookie': clearCookieHeaders() } });
  }

  if (path === '/api/admin/me' && method === 'GET') {
    const guard = await requireAdmin(db, request);
    if (guard.error) return guard.error;
    return sessionResponse(guard.session);
  }

  // --- everything below is authenticated ---
  const mutating = method !== 'GET';
  const guard = await requireAdmin(db, request, { mutating });
  if (guard.error) return guard.error;
  if (mutating && !isAllowedOrigin(request, env)) return fail(403, 'origin_not_allowed', 'origin is not allowlisted');
  const adminId = guard.session.admin_id;

  if (path === '/api/admin/dashboard' && method === 'GET') {
    const states = await db.prepare('SELECT status, COUNT(*) AS n FROM tracks GROUP BY status').all();
    const jobs = await db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
    const drafts = await db.prepare('SELECT status, COUNT(*) AS n FROM drafts GROUP BY status').all();
    const storage = await db
      .prepare(
        `SELECT dropbox_account_id, COUNT(*) AS objects, COALESCE(SUM(size_bytes), 0) AS bytes
         FROM track_storage WHERE state = 'stored' GROUP BY dropbox_account_id`
      )
      .all();
    const storageTotals = await db
      .prepare(`SELECT COUNT(*) AS objects, COALESCE(SUM(size_bytes), 0) AS bytes FROM track_storage WHERE state = 'stored'`)
      .first();
    // Never tokens: only identity, health, and quota columns are selected.
    const dropbox = await db
      .prepare(
        `SELECT id, label, enabled, health, health_error, account_id, display_name,
                quota_used, quota_total, last_verified_at, updated_at
         FROM dropbox_accounts ORDER BY created_at`
      )
      .all();
    const errors = await db
      .prepare('SELECT id, category, stage, track_id, message, created_at FROM error_log ORDER BY created_at DESC LIMIT 20')
      .all();
    const recent = await db
      .prepare('SELECT id, title, artist, status, created_at, error FROM tracks ORDER BY created_at DESC LIMIT 10')
      .all();
    const actions = await db
      .prepare('SELECT action, target, created_at FROM audit_log ORDER BY created_at DESC LIMIT 10')
      .all();
    return json({
      tracks: Object.fromEntries((states.results || []).map((r) => [r.status, r.n])),
      // Job counts are the queue health the Worker can observe from D1:
      // the Queue binding itself exposes no depth metric.
      jobs: Object.fromEntries((jobs.results || []).map((r) => [r.status, r.n])),
      drafts: Object.fromEntries((drafts.results || []).map((r) => [r.status, r.n])),
      storage: {
        objects: storageTotals?.objects ?? 0,
        bytes: storageTotals?.bytes ?? 0,
        by_account: storage.results || [],
      },
      dropbox: dropbox.results || [],
      errors: errors.results || [],
      recent: recent.results || [],
      audit: actions.results || [],
    });
  }

  if (path === '/api/admin/tracks' && method === 'GET') {
    const url = new URL(request.url);
    const q = `%${(url.searchParams.get('q') || '').trim()}%`;
    const limit = Math.min(Number(url.searchParams.get('limit') || 25), 100);
    const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
    const status = url.searchParams.get('status');
    const { results } = await db
      .prepare(
        `SELECT id, title, artist, album, year, genre, language, duration_seconds, status, dropbox_cover_path,
                dropbox_account_id, created_at, error
         FROM tracks
         WHERE (title LIKE ? OR artist LIKE ? OR album LIKE ? OR id LIKE ?)
           ${status ? 'AND status = ?' : ''}
         ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .bind(...(status ? [q, q, q, q, status, limit, offset] : [q, q, q, q, limit, offset]))
      .all();
    return json({ tracks: results || [], limit, offset });
  }

  const trackMatch = path.match(/^\/api\/admin\/tracks\/([A-Za-z0-9-]+)$/);
  if (trackMatch) {
    const trackId = trackMatch[1];
    if (method === 'GET') {
      const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
      if (!track) return fail(404, 'not_found', 'track not found');
      const lyrics = await db.prepare('SELECT * FROM lyrics WHERE track_id = ?').bind(trackId).first();
      const storage = await db.prepare('SELECT * FROM track_storage WHERE track_id = ?').bind(trackId).all();
      return json({
        track: { ...track, duration_display: secondsToDisplay(track.duration_seconds) },
        lyrics: lyrics || null,
        storage: storage.results || [],
      });
    }
    if (method === 'PATCH') {
      const existing = await db.prepare('SELECT id FROM tracks WHERE id = ?').bind(trackId).first();
      if (!existing) return fail(404, 'not_found', 'track not found');
      const body = await readJson(request);
      const updates = [];
      const values = [];
      for (const field of EDITABLE) {
        if (!(field in body)) continue;
        const checked = validateAdminEdit(field, body[field]);
        if (!checked.ok) return fail(400, 'validation', checked.error);
        updates.push(`${field} = ?`);
        values.push(checked.value);
      }
      if (!updates.length) return fail(400, 'validation', 'no editable fields supplied');
      updates.push('updated_at = ?');
      values.push(nowIso(), trackId);
      await db.prepare(`UPDATE tracks SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run();
      await audit(db, adminId, 'track.update', trackId, Object.keys(body));
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      const confirmation = request.headers.get('x-confirm-delete');
      if (confirmation !== trackId) return fail(400, 'confirmation_required', 'x-confirm-delete must equal the track id');
      const marked = await markDeleted(env, trackId);
      await audit(db, adminId, 'track.delete', trackId);
      if (marked) {
        const jobId = await enqueueJob(db, { type: 'cleanup', trackId });
        try {
          await env.IMPORT_QUEUE.send({ jobId, trackId });
        } catch {
          await cleanupTrack(env, trackId).catch(() => {});
        }
      }
      return json({ ok: true, marked });
    }
  }

  const lyricsMatch = path.match(/^\/api\/admin\/tracks\/([A-Za-z0-9-]+)\/lyrics$/);
  if (lyricsMatch && method === 'PUT') {
    const trackId = lyricsMatch[1];
    const track = await db.prepare('SELECT id FROM tracks WHERE id = ?').bind(trackId).first();
    if (!track) return fail(404, 'not_found', 'track not found');
    const body = await readJson(request);
    if (typeof body.text !== 'string') return fail(400, 'validation', 'text is required');
    const checked = validateEdit('lyrics', body.text);
    if (!checked.ok) return fail(400, 'validation', checked.error);
    const segments = Array.isArray(body.segments) ? body.segments : null;
    if (segments) {
      for (const s of segments) {
        if (typeof s.start !== 'number' || typeof s.end !== 'number' || s.end < s.start || typeof s.text !== 'string') {
          return fail(400, 'validation', 'segments need numeric start/end (end >= start) and text');
        }
      }
    }
    await db
      .prepare(
        `INSERT INTO lyrics (track_id, source, format, status, text, segments, manual_override, updated_at)
         VALUES (?, 'manual', ?, 'ready', ?, ?, 1, ?)
         ON CONFLICT (track_id) DO UPDATE SET source='manual', format=excluded.format, status='ready',
           text=excluded.text, segments=excluded.segments, manual_override=1, updated_at=excluded.updated_at`
      )
      .bind(trackId, segments ? 'line' : 'plain', checked.value, segments ? JSON.stringify(segments) : null, nowIso())
      .run();
    await audit(db, adminId, 'lyrics.edit', trackId);
    return json({ ok: true });
  }

  const retryMatch = path.match(/^\/api\/admin\/tracks\/([A-Za-z0-9-]+)\/retry$/);
  if (retryMatch && method === 'POST') {
    const trackId = retryMatch[1];
    const track = await db.prepare('SELECT id, status FROM tracks WHERE id = ?').bind(trackId).first();
    if (!track) return fail(404, 'not_found', 'track not found');
    if (track.status === 'deleted') return fail(409, 'invalid_state', 'deleted tracks cannot be retried');
    await db
      .prepare(`UPDATE tracks SET status='pending', error=NULL, updated_at=? WHERE id=? AND status != 'deleted'`)
      .bind(nowIso(), trackId)
      .run();
    const jobId = await enqueueJob(db, { type: 'import', trackId });
    await env.IMPORT_QUEUE.send({ jobId, trackId });
    await audit(db, adminId, 'track.retry', trackId);
    return json({ ok: true, jobId });
  }

  // Authenticated draft preview: streams the draft's stored Dropbox
  // audio (or cover) through the same Range/HEAD core as the public
  // media route, but for drafts that are not 'ready' and must never be
  // reachable publicly. A valid admin session is required (the guard
  // above); GET is a read, so no CSRF token is needed and an <audio>
  // element can play it with the session cookie. Published/discarded
  // drafts use the public route / no route respectively, so they 404
  // here, exactly like the signed preview path.
  const draftPreview = path.match(/^\/api\/admin\/drafts\/([A-Za-z0-9-]+)\/preview(?:\/(cover))?$/);
  if (draftPreview && (method === 'GET' || method === 'HEAD')) {
    const draftId = draftPreview[1];
    const objectType = draftPreview[2] === 'cover' ? 'cover' : 'audio';
    const draft = await getDraft(db, draftId);
    if (!draft || draft.status === 'published' || draft.status === 'discarded') {
      return fail(404, 'not_found', 'draft not found');
    }
    const objects = await storedObjectsForTrack(db, draftId);
    const stored = objects.find((o) => o.object_type === objectType && o.state === 'stored');
    if (!stored?.object_key || !stored?.dropbox_account_id) return fail(404, 'not_found', 'object not found');
    const account = await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(stored.dropbox_account_id).first();
    if (!account) return fail(503, 'unavailable', 'storage account is not configured');
    if (!account.enabled) return fail(503, 'unavailable', 'storage account is disconnected');
    return streamStoredObject(request, env, {
      account,
      path: stored.object_key,
      objectType,
      storedContentType: stored.content_type,
    });
  }

  // Direct authenticated browser upload (files over the 20 MiB Telegram
  // cap, up to 100 MiB). Raw binary body, never multipart, streamed
  // chunk-by-chunk into a Dropbox upload session: at most one chunk is
  // ever in Worker memory. Session auth + CSRF + origin are enforced
  // by the guard above (this is a mutating admin route).
  if (path === '/api/admin/uploads' && method === 'POST') {
    // Content-Length is checked before any byte is read.
    const lengthHeader = request.headers.get('content-length');
    const declared = lengthHeader == null ? null : Number(lengthHeader);
    if (declared == null || !Number.isInteger(declared) || declared < 0) {
      return fail(413, 'payload_too_large', 'Content-Length is required for direct uploads');
    }
    if (declared > MAX_DIRECT_UPLOAD_BYTES) {
      return fail(413, 'payload_too_large', `direct uploads are capped at ${MAX_DIRECT_UPLOAD_BYTES} bytes`);
    }
    if (declared === 0) return fail(400, 'validation', 'empty file');

    const filename = parseUploadFilename(decodeHeaderValue(request.headers.get('x-file-name')));
    if (!filename) return fail(400, 'validation', 'x-file-name is required and must be a plain file name');
    const contentType = request.headers.get('x-content-type') || '';
    const ext = detectAudioExtension(contentType, filename);
    if (ext === 'bin') {
      return fail(415, 'unsupported_media_type', 'file is not a recognized audio format');
    }
    let adminTitle = null;
    let adminArtist = null;
    for (const [header, field] of [
      ['x-title', 'title'],
      ['x-artist', 'artist'],
    ]) {
      const raw = request.headers.get(header);
      if (raw == null || raw.trim() === '') continue;
      const checked = validateEdit(field, decodeHeaderValue(raw));
      if (!checked.ok) return fail(400, 'validation', checked.error);
      if (field === 'title') adminTitle = checked.value;
      else adminArtist = checked.value;
    }

    const account = await pickAccount(db, env, declared);
    if (!account) {
      return fail(503, 'dropbox_unavailable', 'no enabled Dropbox account is configured or has capacity');
    }

    const draftId = crypto.randomUUID();
    const audioPath = dropboxAudioPath(draftId, ext);
    const ownerLabel = `admin:${guard.session.username}`;
    await createDraft(db, {
      id: draftId,
      ownerId: ownerLabel,
      fileId: null,
      chatId: null,
      messageId: null,
      idempotencyKey: `direct_upload:${draftId}`,
      source: 'direct_upload',
    });
    await db
      .prepare(
        `INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status, source_metadata)
         VALUES (?, NULL, NULL, 'pending', ?)`
      )
      .bind(
        draftId,
        JSON.stringify({ draft: true, direct_upload: true, filename, mimeType: contentType, title: adminTitle, performer: adminArtist })
      )
      .run();
    const initialMetadata = {
      fields: {},
      duration_seconds: null,
      file_size_bytes: declared,
      filename,
      mime_type: contentType || null,
      ext,
      cover_present: false,
      cover_mime: null,
      lyrics_present: false,
      lyrics_format: null,
      lyrics_source: null,
      admin_title: adminTitle,
      admin_artist: adminArtist,
      telegram_title: null,
      telegram_performer: null,
    };
    await updateDraftFields(db, draftId, { metadata_json: JSON.stringify(initialMetadata) });
    await beginOperation(db, {
      trackId: draftId,
      objectKey: audioPath,
      objectType: 'audio',
      accountId: account.id,
      contentType: audioContentType(ext),
    });

    async function failUpload(reason) {
      await failOperation(db, { trackId: draftId, objectKey: audioPath, error: reason });
      await transitionDraft(db, draftId, ['received'], 'failed', { failureReason: String(reason).slice(0, 500) });
      await db
        .prepare(`UPDATE tracks SET status='failed', error=?, updated_at=? WHERE id=? AND status NOT IN ('ready','deleted','deleting')`)
        .bind(String(reason).slice(0, 500), nowIso(), draftId)
        .run();
    }

    let bytesRead = 0;
    async function* counted() {
      for await (const chunk of cappedBodyChunks(request, MAX_DIRECT_UPLOAD_BYTES)) {
        bytesRead += chunk.length;
        yield chunk;
      }
    }
    try {
      await uploadViaSession(db, env, account, audioPath, counted());
    } catch (err) {
      const reason = err instanceof PayloadTooLargeError ? 'direct_upload_too_large' : `direct upload failed: ${err.message}`;
      await failUpload(reason);
      if (err instanceof PayloadTooLargeError) {
        return fail(413, 'payload_too_large', `direct uploads are capped at ${MAX_DIRECT_UPLOAD_BYTES} bytes`);
      }
      return fail(502, 'storage_error', 'Dropbox upload failed');
    }
    if (bytesRead === 0) {
      await failUpload('direct_upload_empty');
      return fail(400, 'validation', 'empty file');
    }
    await completeOperation(db, { trackId: draftId, objectKey: audioPath, sizeBytes: bytesRead });
    await db
      .prepare(`UPDATE tracks SET dropbox_account_id=?, dropbox_path=?, updated_at=? WHERE id=?`)
      .bind(account.id, audioPath, nowIso(), draftId)
      .run();
    const storedMeta = { ...initialMetadata, file_size_bytes: bytesRead };
    await updateDraftFields(db, draftId, { metadata_json: JSON.stringify(storedMeta) });

    const jobId = await enqueueJob(db, { type: 'import', trackId: null, payload: { draft_id: draftId, ext } });
    let queued = true;
    try {
      await env.IMPORT_QUEUE.send({ jobId, draftId });
    } catch (err) {
      // The job row survives; the cron re-enqueues anything stuck in 'queued'.
      queued = false;
      console.error(JSON.stringify({ category: 'queue_send_failed', jobId, message: String(err.message).slice(0, 200) }));
    }
    await audit(db, adminId, 'upload.direct', draftId, { filename, size_bytes: bytesRead });
    return json({ ok: true, draftId, filename, size_bytes: bytesRead, queued }, { status: 201 });
  }

  // Drafts awaiting review (or failed). Approval and discard reuse the
  // Phase 3 state-machine functions with the admin session as the actor;
  // the request body is never trusted for metadata — publishDraft reads
  // the stored draft from D1, exactly like the Telegram approve path.
  if (path === '/api/admin/drafts' && method === 'GET') {
    const url = new URL(request.url);
    const limit = Math.min(Number(url.searchParams.get('limit') || 25), 100);
    const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
    const status = url.searchParams.get('status');
    const allowed = ['awaiting_review', 'failed'];
    const statuses = status ? [status] : allowed;
    if (!statuses.every((s) => allowed.includes(s))) {
      return fail(400, 'validation', 'status must be awaiting_review or failed');
    }
    const placeholders = statuses.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT id, owner_id, status, metadata_json, lyrics, failure_reason, attempts, created_at, updated_at
         FROM drafts WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .bind(...statuses, limit, offset)
      .all();
    return json({
      drafts: (results || []).map((d) => ({
        id: d.id,
        owner_id: d.owner_id,
        status: d.status,
        metadata: parseDraftMetadata(d),
        lyrics_present: Boolean(d.lyrics),
        failure_reason: d.failure_reason,
        attempts: d.attempts,
        created_at: d.created_at,
        updated_at: d.updated_at,
      })),
      limit,
      offset,
    });
  }

  const draftAction = path.match(/^\/api\/admin\/drafts\/([A-Za-z0-9-]+)\/(approve|discard)$/);
  if (draftAction && method === 'POST') {
    const draftId = draftAction[1];
    const draft = await getDraft(db, draftId);
    if (!draft) return fail(404, 'not_found', 'draft not found');
    const result =
      draftAction[2] === 'approve' ? await publishDraft(env, draftId) : await discardDraft(env, draftId);
    if (!result.ok) return fail(409, result.error || 'invalid_state', 'draft cannot be transitioned from its current state');
    await audit(db, adminId, `draft.${draftAction[2]}`, draftId);
    return json({ ok: true, status: result.status || null, already: Boolean(result.already) });
  }

  if (path === '/api/admin/sources' && method === 'GET') {
    const { results } = await db.prepare('SELECT * FROM sources ORDER BY created_at DESC').all();
    return json({ sources: results || [] });
  }

  // Explicit registration. The webhook never enrolls a chat on its own, so this
  // is the only way a Telegram chat becomes importable. Idempotent by chat_id.
  if (path === '/api/admin/sources' && method === 'POST') {
    const body = await readJson(request);
    const chatId = String(body.chat_id ?? '').trim();
    if (!/^-?\d+$/.test(chatId)) return fail(400, 'validation', 'chat_id must be a numeric Telegram chat id');
    const title = typeof body.title === 'string' ? body.title.normalize('NFC').trim().slice(0, 200) : null;
    const kind = body.kind === 'group' ? 'group' : 'channel';

    const existing = await db.prepare('SELECT * FROM sources WHERE chat_id = ?').bind(chatId).first();
    if (existing) {
      // Re-registering an existing chat re-enables it without touching its sequence.
      await db.prepare('UPDATE sources SET enabled=1, updated_at=? WHERE id=?').bind(nowIso(), existing.id).run();
      await audit(db, adminId, 'source.register', existing.id, { chat_id: chatId, existing: true });
      return json({ ok: true, id: existing.id, existing: true, enabled: true });
    }

    const id = crypto.randomUUID();
    await db
      .prepare(`INSERT INTO sources (id, chat_id, title, kind, enabled) VALUES (?, ?, ?, ?, 1)`)
      .bind(id, chatId, title, kind)
      .run();
    await audit(db, adminId, 'source.register', id, { chat_id: chatId });
    return json({ ok: true, id, existing: false, enabled: true });
  }

  const sourceMatch = path.match(/^\/api\/admin\/sources\/([A-Za-z0-9-]+)$/);
  if (sourceMatch && method === 'PATCH') {
    const body = await readJson(request);
    if (typeof body.enabled !== 'boolean') return fail(400, 'validation', 'enabled must be boolean');
    await db
      .prepare('UPDATE sources SET enabled=?, updated_at=? WHERE id=?')
      .bind(body.enabled ? 1 : 0, nowIso(), sourceMatch[1])
      .run();
    await audit(db, adminId, 'source.toggle', sourceMatch[1], { enabled: body.enabled });
    return json({ ok: true });
  }

  const sourceCheck = path.match(/^\/api\/admin\/sources\/([A-Za-z0-9-]+)\/check$/);
  if (sourceCheck && method === 'POST') {
    const source = await db.prepare('SELECT * FROM sources WHERE id = ?').bind(sourceCheck[1]).first();
    if (!source) return fail(404, 'not_found', 'source not found');
    try {
      const chat = await telegram.getChat(env, source.chat_id);
      await db
        .prepare(`UPDATE sources SET access_status='ok', access_error=NULL, title=?, updated_at=? WHERE id=?`)
        .bind(chat.title || chat.username || source.chat_id, nowIso(), source.id)
        .run();
      return json({ ok: true, title: chat.title, type: chat.type });
    } catch (err) {
      await db
        .prepare(`UPDATE sources SET access_status='error', access_error=?, updated_at=? WHERE id=?`)
        .bind(String(err.message).slice(0, 300), nowIso(), source.id)
        .run();
      return json({ ok: false, error: err.message });
    }
  }

  if (path === '/api/admin/dropbox/accounts' && method === 'GET') {
    const { results } = await db
      .prepare(
        `SELECT id, label, enabled, health, health_error, account_id, display_name,
                quota_used, quota_total, folder, last_verified_at, updated_at
         FROM dropbox_accounts ORDER BY created_at`
      )
      .all();
    return json({ accounts: results || [] });
  }

  if (path === '/api/admin/dropbox/connect' && method === 'POST') {
    let redirectUri;
    try {
      redirectUri = dropboxRedirectUri(env);
    } catch (err) {
      return fail(503, 'not_configured', err.message);
    }
    const state = crypto.randomUUID();
    await db
      .prepare('INSERT INTO oauth_states (state, admin_id, expires_at) VALUES (?, ?, ?)')
      .bind(state, adminId, new Date(Date.now() + 10 * 60 * 1000).toISOString())
      .run();
    return json({ url: authorizeUrl(env, { state, redirectUri }) });
  }

  const dbxMatch = path.match(/^\/api\/admin\/dropbox\/accounts\/([A-Za-z0-9-]+)$/);
  if (dbxMatch && method === 'PATCH') {
    const body = await readJson(request);
    if (typeof body.enabled !== 'boolean') return fail(400, 'validation', 'enabled must be boolean');
    await db
      .prepare('UPDATE dropbox_accounts SET enabled=?, updated_at=? WHERE id=?')
      .bind(body.enabled ? 1 : 0, nowIso(), dbxMatch[1])
      .run();
    return json({ ok: true });
  }

  /**
   * Disconnect: disables the account and invalidates its stored tokens.
   * It never deletes Dropbox files and never touches track_storage rows:
   * disconnecting an account must not delete its files, and media serving
   * already skips disconnected accounts (503) while leaving objects intact.
   */
  async function disconnectDropboxAccount(accountId) {
    const account = await db.prepare('SELECT id FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
    if (!account) return fail(404, 'not_found', 'account not found');
    await db
      .prepare('UPDATE dropbox_accounts SET enabled=0, refresh_token_enc=?, refresh_token_iv=?, access_token=NULL, health=?, updated_at=? WHERE id=?')
      .bind('revoked', 'revoked', 'revoked', nowIso(), accountId)
      .run();
    await audit(db, adminId, 'dropbox.disconnect', accountId);
    return json({ ok: true });
  }
  if (dbxMatch && method === 'DELETE') {
    return disconnectDropboxAccount(dbxMatch[1]);
  }
  const dbxDisconnect = path.match(/^\/api\/admin\/dropbox\/accounts\/([A-Za-z0-9-]+)\/disconnect$/);
  if (dbxDisconnect && method === 'POST') {
    return disconnectDropboxAccount(dbxDisconnect[1]);
  }

  const dbxCheck = path.match(/^\/api\/admin\/dropbox\/accounts\/([A-Za-z0-9-]+)\/(check|verify)$/);
  if (dbxCheck && method === 'POST') {
    const account = await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(dbxCheck[1]).first();
    if (!account) return fail(404, 'not_found', 'account not found');
    return json(await checkAccount(db, env, account));
  }

  if (path === '/api/admin/errors' && method === 'GET') {
    const url = new URL(request.url);
    const q = `%${(url.searchParams.get('q') || '').trim()}%`;
    const { results } = await db
      .prepare(
        `SELECT id, category, stage, track_id, message, created_at FROM error_log
         WHERE message LIKE ? OR category LIKE ? ORDER BY created_at DESC LIMIT 100`
      )
      .bind(q, q)
      .all();
    const dead = await db
      .prepare(`SELECT id, type, track_id, attempts, last_error FROM jobs WHERE status='dead' LIMIT 50`)
      .all();
    return json({ errors: results || [], dead_letters: dead.results || [] });
  }

  if (path === '/api/admin/telegram/test' && method === 'POST') {
    try {
      const me = await telegram.getMe(env);
      const info = await telegram.getWebhookInfo(env);
      return json({
        ok: true,
        bot: { id: me.id, username: me.username },
        webhook: { url: info.url || null, pending: info.pending_update_count ?? null, last_error: info.last_error_message || null },
      });
    } catch (err) {
      return json({ ok: false, error: err.message, code: err.code || 'error' }, { status: 200 });
    }
  }

  if (path === '/api/admin/telegram/webhook' && method === 'POST') {
    try {
      const url = await registerWebhook(env, env.PUBLIC_WORKER_URL);
      await audit(db, adminId, 'telegram.webhook', url);
      return json({ ok: true, url });
    } catch (err) {
      return json({ ok: false, error: err.message }, { status: 502 });
    }
  }

  if (path === '/api/admin/health' && method === 'GET') {
    return json(await healthReport(env));
  }

  return fail(404, 'not_found', 'unknown admin route');
}

/** Dropbox OAuth callback. State is validated and single-use. */
export async function handleDropboxCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return fail(400, 'bad_request', 'missing code or state');

  const row = await env.DB.prepare('SELECT * FROM oauth_states WHERE state = ?').bind(state).first();
  if (!row) return fail(400, 'invalid_state', 'unknown OAuth state');
  await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run();
  if (Date.parse(row.expires_at) <= Date.now()) return fail(400, 'expired_state', 'OAuth state expired');

  let redirectUri;
  try {
    redirectUri = dropboxRedirectUri(env);
  } catch (err) {
    return fail(503, 'not_configured', err.message);
  }
  const token = await exchangeCode(env, code, redirectUri);
  if (!token.refresh_token) return fail(400, 'no_refresh_token', 'Dropbox did not return a refresh token');
  await storeAccount(env.DB, env, { label: token.account_id || 'Dropbox account', refreshToken: token.refresh_token });
  return new Response('Dropbox account connected. You can close this window.', {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

export { importTrack };
