/**
 * Dropbox OAuth via Telegram: state creation/expiry/replay rejection,
 * code exchange + encrypted persistence, disconnect semantics, and
 * the display-status mapping. No live Dropbox call is made: fetch is
 * stubbed at the token endpoint.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount } from './harness.js';
import {
  authorizeUrl,
  storeAccount,
  disconnectAccount,
  accountDisplayStatus,
  dropboxRedirectUri,
} from '../src/services/dropbox.js';
import { handleDropboxCallback } from '../src/routes/dropbox.js';

const OWNER = 777001;

async function seedState(env, { state = 'state-1', ownerId = OWNER, chatId = OWNER, expiresInMs = 10 * 60 * 1000 } = {}) {
  await env.DB.prepare(
    'INSERT INTO oauth_states (state, admin_id, owner_id, chat_id, purpose, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(state, '', String(ownerId), String(chatId), 'dropbox_connect', new Date(Date.now() + expiresInMs).toISOString())
    .run();
  return state;
}

/** Stubs fetch for the Dropbox token endpoint + Telegram sendMessage. */
function stubTokenExchange({ refreshToken = 'refresh-token-1', ok = true } = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(String(url));
    if (String(url).includes('oauth2/token')) {
      if (!ok) return new Response('bad', { status: 400 });
      return new Response(JSON.stringify({ refresh_token: refreshToken, account_id: 'dbid:abc' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).includes('/sendMessage')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return original(url, init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('redirect URI and authorize URL use the new Telegram callback path', () => {
  const env = fakeEnv({ DROPBOX_APP_KEY: 'app-key' });
  assert.equal(dropboxRedirectUri(env), 'https://sonora-cloud.test.workers.dev/api/dropbox/callback');
  const url = authorizeUrl(env, { state: 's1' });
  assert.match(url, /api%2Fdropbox%2Fcallback/);
  assert.doesNotMatch(url, /admin/);
});

test('callback rejects missing params and unknown states', async () => {
  const env = fakeEnv();
  const missing = await worker.fetch(new Request('https://sonora.test/api/dropbox/callback'), env);
  assert.equal(missing.status, 400);
  const unknown = await worker.fetch(new Request('https://sonora.test/api/dropbox/callback?code=c&state=nope'), env);
  assert.equal(unknown.status, 400);
  assert.doesNotMatch(await unknown.text(), /token/i);
});

test('callback consumes the state once: replay is rejected and the account is stored encrypted', async () => {
  const env = fakeEnv({ DROPBOX_APP_KEY: 'app-key' });
  await seedState(env, { state: 'once-1' });
  const stub = stubTokenExchange({});
  try {
    const first = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=code-1&state=once-1'),
      env
    );
    assert.equal(first.status, 200);
    assert.match(await first.text(), /Dropbox connected/);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).n, 0, 'state is consumed');
    const account = await env.DB.prepare('SELECT * FROM dropbox_accounts').first();
    assert.ok(account, 'the account must be persisted');
    assert.equal(account.label, 'dbid:abc');
    assert.notEqual(account.refresh_token_enc, 'refresh-token-1', 'the refresh token is stored encrypted, not in clear');
    assert.equal(account.health, 'unverified');
    // Replay with the same state: unknown state now.
    const replay = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=code-1&state=once-1'),
      env
    );
    assert.equal(replay.status, 400);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 1, 'replay must not create a second account');
  } finally {
    stub.restore();
  }
});

test('callback rejects expired states and consumes them', async () => {
  const env = fakeEnv();
  await seedState(env, { state: 'old-1', expiresInMs: -1000 });
  const stub = stubTokenExchange({});
  try {
    const res = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=c&state=old-1'),
      env
    );
    assert.equal(res.status, 400);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).n, 0);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 0);
  } finally {
    stub.restore();
  }
});

test('exchange failure gives a generic error page and notifies the owner best-effort', async () => {
  const env = fakeEnv();
  await seedState(env, { state: 'bad-1' });
  const stub = stubTokenExchange({ ok: false });
  try {
    const res = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=c&state=bad-1'),
      env
    );
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /refresh|token/i);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 0);
  } finally {
    stub.restore();
  }
});

test('storeAccount encrypts the refresh token via the configured key', async () => {
  const env = fakeEnv();
  const id = await storeAccount(env.DB, env, { label: 'L', refreshToken: 'secret-refresh' });
  const row = await env.DB.prepare('SELECT refresh_token_enc, refresh_token_iv FROM dropbox_accounts WHERE id = ?').bind(id).first();
  assert.ok(row.refresh_token_enc && row.refresh_token_enc !== 'secret-refresh');
  assert.ok(row.refresh_token_iv);
});

test('disconnect never deletes files or storage rows, and revokes tokens', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, status, dropbox_account_id, dropbox_path) VALUES (?, 'ready', ?, '/SONORA/audio/x.mp3')`)
    .bind(trackId, accountId)
    .run();
  await env.DB.prepare(
    `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, state, idempotency_key) VALUES (?, 'dropbox', '/SONORA/audio/x.mp3', 'audio', ?, 'stored', ?)`
  )
    .bind(trackId, accountId, 'k1')
    .run();
  assert.equal(await disconnectAccount(env.DB, accountId), true);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  assert.equal(account.enabled, 0);
  assert.equal(account.refresh_token_enc, 'revoked');
  assert.equal(account.refresh_token_iv, 'revoked');
  assert.equal(account.access_token, null);
  assert.equal(account.health, 'revoked');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM track_storage WHERE track_id = ?').bind(trackId).first()).n, 1, 'storage rows are untouched');
  assert.equal((await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first()).status, 'ready', 'the track row is untouched');
  assert.equal(await disconnectAccount(env.DB, 'no-such-account'), false);
});

test('account display status mapping', () => {
  assert.equal(accountDisplayStatus({ enabled: 0, health: 'healthy' }), 'Disconnected');
  assert.equal(accountDisplayStatus({ enabled: 1, health: 'healthy' }), 'Healthy');
  assert.equal(accountDisplayStatus({ enabled: 1, health: 'unverified' }), 'Not verified');
  assert.equal(accountDisplayStatus({ enabled: 1, health: 'error' }), 'Needs reconnect');
  assert.equal(accountDisplayStatus({ enabled: 1, health: 'revoked' }), 'Needs reconnect');
  assert.equal(accountDisplayStatus(null), 'Disconnected');
});
