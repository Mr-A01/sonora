/**
 * Multi-account Dropbox storage. Dropbox is the only persistent file
 * storage; audio and covers live under /SONORA/ in the connected accounts.
 * Refresh tokens are AES-GCM encrypted at rest; access tokens are cached in D1 only.
 * Tokens are never logged.
 */
import { decrypt, encrypt } from '../lib/crypto.js';
import { validatePublicWorkerUrl } from '../lib/origin.js';
import { nowIso as ts } from '../lib/ids.js';

export class DropboxError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'DropboxError';
    this.status = status;
    this.retryable = retryable;
  }
}

const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';

function secret(env) {
  if (!env.TOKEN_ENCRYPTION_KEY) throw new DropboxError('TOKEN_ENCRYPTION_KEY is not configured');
  return env.TOKEN_ENCRYPTION_KEY;
}

export async function refreshAccessToken(env, account) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: await decrypt(account.refresh_token_enc, account.refresh_token_iv, secret(env)),
    client_id: env.DROPBOX_APP_KEY,
    client_secret: env.DROPBOX_APP_SECRET,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new DropboxError(`token refresh failed: HTTP ${res.status} ${text.slice(0, 200)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  const json = await res.json();
  const expiresAt = new Date(Date.now() + (json.expires_in || 14400) * 1000).toISOString();
  return { accessToken: json.access_token, expiresAt };
}

export async function getAccessToken(db, env, account) {
  const expires = account.access_expires_at ? Date.parse(account.access_expires_at) : 0;
  if (account.access_token && expires - Date.now() > 60_000) return account.access_token;
  const { accessToken, expiresAt } = await refreshAccessToken(env, account);
  await db
    .prepare('UPDATE dropbox_accounts SET access_token = ?, access_expires_at = ?, updated_at = ? WHERE id = ?')
    .bind(accessToken, expiresAt, ts(), account.id)
    .run();
  return accessToken;
}

export async function exchangeCode(env, code, redirectUri) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: env.DROPBOX_APP_KEY,
    client_secret: env.DROPBOX_APP_SECRET,
    redirect_uri: redirectUri,
  });
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  if (!res.ok) throw new DropboxError(`code exchange failed: HTTP ${res.status}`, { status: res.status });
  return res.json();
}

/**
 * The Dropbox OAuth redirect URI, built only from the validated Worker
 * origin. Throws (via validatePublicWorkerUrl) while PUBLIC_WORKER_URL
 * is still the placeholder, so a wrong redirect URI is never registered
 * with Dropbox. Both the connect handler and the OAuth callback use
 * this one derivation.
 */
export function dropboxRedirectUri(env) {
  return `${validatePublicWorkerUrl(env)}/api/admin/dropbox/callback`;
}

export function authorizeUrl(env, { state, redirectUri } = {}) {
  // The redirect URI is always derived from the validated origin. A
  // caller-supplied value is accepted only when it is exactly that
  // derivation, so no unvalidated string can reach Dropbox.
  const derived = dropboxRedirectUri(env);
  if (redirectUri != null && redirectUri !== derived) {
    throw new Error(
      'Dropbox redirect URI must be built from PUBLIC_WORKER_URL. ' +
        'Set PUBLIC_WORKER_URL in wrangler.jsonc to the real deployed Worker origin, then redeploy.'
    );
  }
  const params = new URLSearchParams({
    client_id: env.DROPBOX_APP_KEY,
    response_type: 'code',
    token_access_type: 'offline',
    redirect_uri: derived,
    state,
  });
  return `https://www.dropbox.com/oauth2/authorize?${params.toString()}`;
}

export async function storeAccount(db, env, { label, refreshToken, folder = '/sonora' }) {
  const { ciphertext, iv } = await encrypt(refreshToken, secret(env));
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO dropbox_accounts (id, label, refresh_token_enc, refresh_token_iv, folder, health)
       VALUES (?, ?, ?, ?, ?, 'unverified')`
    )
    .bind(id, label, ciphertext, iv, folder)
    .run();
  return id;
}

async function rpc(env, token, endpoint, body) {
  const res = await fetch(`${API}${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new DropboxError(`${endpoint} failed: HTTP ${res.status} ${text.slice(0, 200)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  if (res.status === 204) return null;
  return res.json();
}

export async function checkAccount(db, env, account) {
  try {
    const token = await getAccessToken(db, env, account);
    const account_info = await rpc(env, token, '/users/get_current_account', null);
    const usage = await rpc(env, token, '/users/get_space_usage', null);
    const total = usage?.allocation?.allocated ?? null;
    const used = usage?.used ?? null;
    await db
      .prepare(
        `UPDATE dropbox_accounts SET health='healthy', health_error=NULL, quota_used=?, quota_total=?,
         account_id=?, display_name=?, last_verified_at=?, updated_at=? WHERE id=?`
      )
      .bind(used, total, account_info?.account_id ?? null, account_info?.name?.display_name ?? null, ts(), ts(), account.id)
      .run();
    return { ok: true, email: account_info?.email ?? null, used, total };
  } catch (err) {
    await db
      .prepare(`UPDATE dropbox_accounts SET health='error', health_error=?, updated_at=? WHERE id=?`)
      .bind(String(err.message).slice(0, 300), ts(), account.id)
      .run();
    return { ok: false, error: err.message };
  }
}

/** Capacity-aware selection: smallest healthy account with room, else first healthy. */
export async function pickAccount(db, env, sizeBytes) {
  const { results } = await db
    .prepare(`SELECT * FROM dropbox_accounts WHERE enabled = 1 AND health IN ('healthy','unverified') ORDER BY quota_used ASC`)
    .all();
  const accounts = results || [];
  if (!accounts.length) return null;
  for (const account of accounts) {
    if (account.quota_total == null || account.quota_used == null) return account;
    if (account.quota_total - account.quota_used > sizeBytes + 1024 * 1024) return account;
  }
  return null;
}

export async function uploadFile(db, env, account, path, bytes) {
  const token = await getAccessToken(db, env, account);
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'dropbox-api-arg': JSON.stringify({
        path,
        mode: 'overwrite',
        autorename: false,
        mute: true,
      }),
    },
    body: bytes,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new DropboxError(`upload failed: HTTP ${res.status} ${text.slice(0, 200)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  return res.json();
}

/* ------------------------------------------------------------------ */
/* Upload sessions: chunked streaming upload for files too large to   */
/* hold in Worker memory (the admin direct-upload path, up to          */
/* MAX_DIRECT_UPLOAD_BYTES). Dropbox has no session-abort call: if a  */
/* session fails before finish, nothing is committed — no partial      */
/* object exists, so callers only need to record the failure in D1.    */
/* ------------------------------------------------------------------ */

/** One session chunk. Larger chunks are rejected by Dropbox; smaller is fine. */
export const UPLOAD_SESSION_CHUNK_BYTES = 4 * 1024 * 1024;
/** Admin direct-upload ceiling: a Worker platform streaming limit, not a Dropbox limit. */
export const MAX_DIRECT_UPLOAD_BYTES = 100 * 1024 * 1024;

async function sessionCall(token, endpoint, arg, body) {
  const res = await fetch(`${CONTENT}${endpoint}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'dropbox-api-arg': JSON.stringify(arg),
    },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new DropboxError(`${endpoint} failed: HTTP ${res.status} ${text.slice(0, 200)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  if (res.status === 204) return null;
  return res.json();
}

async function sessionStartWithToken(token) {
  const result = await sessionCall(token, '/files/upload_session/start', { close: false }, new Uint8Array(0));
  if (!result?.session_id) throw new DropboxError('upload session start returned no session_id');
  return result.session_id;
}

async function sessionAppendWithToken(token, sessionId, offset, bytes) {
  await sessionCall(
    token,
    '/files/upload_session/append_v2',
    { cursor: { session_id: sessionId, offset }, close: false },
    bytes
  );
}

async function sessionFinishWithToken(token, sessionId, offset, path, bytes) {
  return sessionCall(
    token,
    '/files/upload_session/finish',
    { cursor: { session_id: sessionId, offset }, commit: { path, mode: 'add', autorename: false, mute: true } },
    bytes
  );
}

export async function uploadSessionStart(db, env, account) {
  return sessionStartWithToken(await getAccessToken(db, env, account));
}

export async function uploadSessionAppend(db, env, account, sessionId, offset, bytes) {
  return sessionAppendWithToken(await getAccessToken(db, env, account), sessionId, offset, bytes);
}

export async function uploadSessionFinish(db, env, account, sessionId, offset, path, bytes) {
  return sessionFinishWithToken(await getAccessToken(db, env, account), sessionId, offset, path, bytes);
}

function concatPieces(pieces, total) {
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

/**
 * Streams `source` into Dropbox as one upload session, holding at most
 * one chunk (plus one inbound read piece) in memory at a time. `source`
 * may be a ReadableStream or an async/sync iterable of Uint8Arrays.
 * Every full chunk is appended in offset order; the remainder is
 * committed by exactly one finish call. Any error (including a source
 * error mid-stream) propagates before finish, so no partial object is
 * left in Dropbox. Returns the Dropbox finish metadata.
 */
export async function uploadViaSession(db, env, account, path, source, { chunkSize = UPLOAD_SESSION_CHUNK_BYTES } = {}) {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('chunkSize must be a positive integer');
  const token = await getAccessToken(db, env, account);
  const sessionId = await sessionStartWithToken(token);
  const pieces = [];
  let buffered = 0;
  let offset = 0;

  async function flushFullChunks() {
    while (buffered >= chunkSize) {
      const all = concatPieces(pieces, buffered);
      const chunk = all.slice(0, chunkSize);
      const rest = all.slice(chunkSize);
      await sessionAppendWithToken(token, sessionId, offset, chunk);
      offset += chunkSize;
      pieces.length = 0;
      if (rest.length) pieces.push(rest);
      buffered = rest.length;
    }
  }

  const iterator =
    typeof source?.getReader === 'function'
      ? (async function* () {
          const reader = source.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              yield value;
            }
          } finally {
            try {
              await reader.cancel();
            } catch {
              // Already closed/errored: nothing to cancel.
            }
          }
        })()
      : source[Symbol.asyncIterator]
        ? source
        : source[Symbol.iterator]
          ? source
          : null;
  if (!iterator) throw new Error('upload source must be a ReadableStream or an iterable of Uint8Arrays');

  for await (const piece of iterator) {
    if (!(piece instanceof Uint8Array)) throw new Error('upload source must yield Uint8Arrays');
    if (piece.length) {
      pieces.push(piece);
      buffered += piece.length;
      await flushFullChunks();
    }
  }
  const remainder = concatPieces(pieces, buffered);
  // A zero-byte source must never commit an empty object: callers treat
  // it as an empty upload (the admin endpoint rejects it before any
  // storage row is marked stored). A file that is an exact multiple of
  // the chunk size still finishes here, because offset > 0 in that case.
  if (offset === 0 && remainder.length === 0) throw new Error('upload source is empty');
  return sessionFinishWithToken(token, sessionId, offset, path, remainder);
}

export async function deleteFile(db, env, account, path) {
  const token = await getAccessToken(db, env, account);
  try {
    return await rpc(env, token, '/files/delete_v2', { path });
  } catch (err) {
    if (err.status === 409) return { already_gone: true };
    throw err;
  }
}

/** File metadata (size, name, content hash). Returns null when the path does not exist. */
export async function getMetadata(db, env, account, path) {
  const token = await getAccessToken(db, env, account);
  try {
    return await rpc(env, token, '/files/get_metadata', { path });
  } catch (err) {
    if (err.status === 409) return null;
    throw err;
  }
}

/**
 * Download a file, optionally a single byte range. The response body is
 * passed through as a stream: the whole file is never buffered in Worker
 * memory. Callers must forward the caller's Range header unchanged and
 * build their own response headers from the metadata they already hold.
 * Returns { status, headers, body } where body is the upstream stream.
 */
export async function downloadFile(db, env, account, path, { range = null } = {}) {
  const token = await getAccessToken(db, env, account);
  const headers = {
    authorization: `Bearer ${token}`,
    'dropbox-api-arg': JSON.stringify({ path }),
  };
  if (range) headers.range = range;
  const res = await fetch(`${CONTENT}/files/download`, { method: 'POST', headers });
  if (!res.ok) {
    const text = await res.text();
    throw new DropboxError(`download failed: HTTP ${res.status} ${text.slice(0, 200)}`, {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  return { status: res.status, headers: res.headers, body: res.body };
}

