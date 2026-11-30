/**
 * Public media delivery with HTTP Range support for seeking.
 * Audio and covers are resolved from D1 (track_storage) and streamed from
 * Dropbox. No Dropbox token, signed URL, or private URL ever reaches the
 * browser, and the file is never buffered in Worker memory: the Dropbox
 * response body is passed through as a stream.
 * Only 'ready', non-deleted tracks are served.
 */
import { downloadFile, getMetadata, DropboxError } from '../services/dropbox.js';
import { storedObjectsForTrack } from '../services/storage.js';
import { audioContentType } from '../services/audio.js';
import { fail } from '../lib/http.js';

function extOf(path) {
  const base = String(path).split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function contentTypeFor(objectType, path, storedType) {
  if (storedType) return storedType;
  if (objectType === 'cover') {
    const ext = extOf(path);
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    return 'image/jpeg';
  }
  return audioContentType(extOf(path));
}

/**
 * Parse a single-range `Range` header against a known size.
 * Returns { start, end } (inclusive), or null when the range is missing,
 * malformed, multi-part, or unsatisfiable — all of which the caller turns
 * into 416 with `Content-Range: bytes *\/<size>`.
 */
export function parseRangeHeader(rangeHeader, size) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;
  if (match[1] === '' && match[2] === '') return null;
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (end >= size) end = size - 1;
  }
  if (start > end || start >= size) return null;
  return { start, end };
}

/**
 * Streams one already-resolved Dropbox object to the caller, with HTTP
 * Range support. Shared by the public media route and the authenticated
 * draft preview routes: Range parsing, HEAD handling, 206/416 responses,
 * and the Dropbox pass-through live in exactly one place, so the preview
 * routes cannot drift from public-route behavior. Callers own all
 * authorization and visibility decisions (ready-track check, draft
 * state, signed-URL verification) before calling this; this function
 * performs no access control beyond resolving the account and object.
 *
 * Never buffers the file: the Dropbox response body is passed through.
 * No token, signed URL, or private URL ever reaches the response.
 */
export async function streamStoredObject(request, env, { account, path, objectType, storedContentType = null }) {
  let meta;
  try {
    meta = await getMetadata(env.DB, env, account, path);
  } catch (err) {
    if (err instanceof DropboxError) return fail(502, 'storage_error', 'storage lookup failed');
    throw err;
  }
  if (!meta) return fail(404, 'not_found', 'object not found');
  const size = Number(meta.size);
  if (!Number.isFinite(size) || size < 0) return fail(502, 'storage_error', 'storage returned an invalid size');

  const contentType = contentTypeFor(objectType, path, storedContentType);
  const etag = meta.content_hash ? `"${meta.content_hash}"` : undefined;
  const baseHeaders = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    ...(etag ? { etag } : {}),
  };

  const rangeHeader = request.headers.get('range');
  if (request.method === 'HEAD') {
    if (rangeHeader) {
      const range = parseRangeHeader(rangeHeader, size);
      if (!range) {
        return new Response(null, { status: 416, headers: { ...baseHeaders, 'content-range': `bytes */${size}` } });
      }
      return new Response(null, {
        status: 206,
        headers: {
          ...baseHeaders,
          'content-range': `bytes ${range.start}-${range.end}/${size}`,
          'content-length': String(range.end - range.start + 1),
        },
      });
    }
    return new Response(null, { status: 200, headers: { ...baseHeaders, 'content-length': String(size) } });
  }

  if (rangeHeader) {
    const range = parseRangeHeader(rangeHeader, size);
    if (!range) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, 'content-range': `bytes */${size}` } });
    }
    let upstream;
    try {
      upstream = await downloadFile(env.DB, env, account, path, { range: `bytes=${range.start}-${range.end}` });
    } catch (err) {
      if (err instanceof DropboxError && err.status === 416) {
        return new Response(null, { status: 416, headers: { ...baseHeaders, 'content-range': `bytes */${size}` } });
      }
      if (err instanceof DropboxError && err.status === 409) return fail(404, 'not_found', 'object not found');
      if (err instanceof DropboxError) return fail(502, 'storage_error', 'storage download failed');
      throw err;
    }
    return new Response(upstream.body, {
      status: 206,
      headers: {
        ...baseHeaders,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': String(range.end - range.start + 1),
      },
    });
  }

  let upstream;
  try {
    upstream = await downloadFile(env.DB, env, account, path);
  } catch (err) {
    if (err instanceof DropboxError && err.status === 409) return fail(404, 'not_found', 'object not found');
    if (err instanceof DropboxError) return fail(502, 'storage_error', 'storage download failed');
    throw err;
  }
  return new Response(upstream.body, {
    status: 200,
    headers: { ...baseHeaders, 'content-length': String(size) },
  });
}

export async function serveMedia(request, env, trackId, kind = 'audio') {
  const objectType = kind === 'cover' ? 'cover' : 'audio';
  if (!/^[A-Za-z0-9-]+$/.test(trackId || '')) return fail(400, 'bad_request', 'invalid track id');

  const track = await env.DB.prepare(
    `SELECT id, status, deleted_at, dropbox_account_id, dropbox_path, dropbox_cover_account_id, dropbox_cover_path
     FROM tracks WHERE id = ?`
  )
    .bind(trackId)
    .first();
  if (!track || track.status !== 'ready' || track.deleted_at) return fail(404, 'not_found', 'track not found');

  // Prefer the D1 pool record; fall back to the denormalized track columns.
  const objects = await storedObjectsForTrack(env.DB, trackId);
  const stored = objects.find((o) => o.object_type === objectType && o.state === 'stored');
  const fallbackPath = objectType === 'cover' ? track.dropbox_cover_path : track.dropbox_path;
  const fallbackAccount = objectType === 'cover' ? track.dropbox_cover_account_id : track.dropbox_account_id;
  const path = stored?.object_key || fallbackPath;
  const accountId = stored?.dropbox_account_id || fallbackAccount;
  if (!path || !accountId) return fail(404, 'not_found', 'object not found');

  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  if (!account) return fail(503, 'unavailable', 'storage account is not configured');
  if (!account.enabled) return fail(503, 'unavailable', 'storage account is disconnected');

  return streamStoredObject(request, env, {
    account,
    path,
    objectType,
    storedContentType: stored?.content_type ?? null,
  });
}
