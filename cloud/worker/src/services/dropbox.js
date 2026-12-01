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
  return `${validatePublicWorkerUrl(env)}/api/dropbox/callback`;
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

/**
 * Display status for Telegram /dropbox and health summaries. Never
 * exposes tokens, paths, or account ids.
 */
export function accountDisplayStatus(account) {
  if (!account || !account.enabled) return 'Disconnected';
  if (account.health === 'healthy') return 'Healthy';
  if (account.health === 'unverified') return 'Not verified';
  if (account.health === 'error' || account.health === 'revoked') return 'Needs reconnect';
  return 'Not verified';
}

/**
 * Disconnect: disables the account and invalidates its stored tokens.
 * Never deletes Dropbox files and never touches track_storage rows.
 * Returns false when the account does not exist.
 */
export async function disconnectAccount(db, accountId) {
  const account = await db.prepare('SELECT id FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  if (!account) return false;
  await db
    .prepare(`UPDATE dropbox_accounts SET enabled=0, refresh_token_enc=?, refresh_token_iv=?, access_token=NULL, health=?, updated_at=? WHERE id=?`)
    .bind('revoked', 'revoked', 'revoked', ts(), accountId)
    .run();
  return true;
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

