/**
 * Dropbox OAuth scopes / work-account restriction regression tests.
 *
 * The authorize URL requests NO `scope` parameter at all: per Dropbox's
 * authorization documentation, omitting `scope` means the authorization
 * page requests every scope enabled on the app's Permissions tab in the
 * App Console. The grant is therefore console-governed. If any team
 * scope (team_data.*, team_info.*, members.*, groups.*) is enabled
 * there, Dropbox shows "Please sign in with a work account" and only a
 * Dropbox Business team admin can authorize the app — no code change
 * can fix that; the owner must disable the team scopes in the console.
 * These tests pin the code side of that contract: no scope parameter,
 * no team-scope string, and no role/scope override anywhere in the
 * generated URL or the token-exchange body, so a personal account can
 * authorize the app once the console holds only user scopes.
 *
 * Also pinned here: exact redirect URI (single encoding), the
 * single-use expiring state lifecycle, refresh-token encryption at
 * rest, token-refresh success/failure recovery, upload idempotency,
 * and that no token or secret ever appears in an authorize URL, a
 * callback response, an error message, or a log line.
 *
 * No live Dropbox call is made: fetch is stubbed. dropboxapi.com is
 * never contacted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeEnv, seedDropboxAccount } from './harness.js';
import {
  authorizeUrl,
  dropboxRedirectUri,
  exchangeCode,
  getAccessToken,
  refreshAccessToken,
  storeAccount,
  uploadFile,
  checkAccount,
  DropboxError,
} from '../src/services/dropbox.js';
import { handleDropboxCallback } from '../src/routes/dropbox.js';
import { decrypt } from '../src/lib/crypto.js';
import { dropboxAudioPath } from '../src/lib/ids.js';
import { recordDropboxObject } from '../src/services/storage.js';

const PRODUCTION_ORIGIN = 'https://sonora-cloud.nvidiacs03.workers.dev';
const PRODUCTION_REDIRECT_URI = `${PRODUCTION_ORIGIN}/api/dropbox/callback`;

const TEAM_SCOPE_STRINGS = [
  'team_data.member',
  'team_data.team_space',
  'team_data.',
  'team_info.',
  'members.read',
  'members.write',
  'groups.read',
  'groups.write',
  'team_data',
  'team_info',
];

async function seedState(env, { state = 'scope-state-1', expiresInMs = 10 * 60 * 1000 } = {}) {
  await env.DB.prepare(
    'INSERT INTO oauth_states (state, admin_id, owner_id, chat_id, purpose, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(state, '', '777001', '777001', 'dropbox_connect', new Date(Date.now() + expiresInMs).toISOString())
    .run();
  return state;
}

/** Stubs fetch for the Dropbox token endpoint + Telegram sendMessage. */
function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function telegramOk() {
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
    headers: { 'content-type': 'application/json' },
  });
}

test('authorize URL requests no scopes and no team-scope strings', () => {
  const env = fakeEnv({ PUBLIC_WORKER_URL: PRODUCTION_ORIGIN, DROPBOX_APP_KEY: 'app-key' });
  const url = authorizeUrl(env, { state: 'state-1' });
  const parsed = new URL(url);

  // The complete parameter set: exactly these five, nothing else. In
  // particular there is no `scope`, `include_granted_scopes`, or
  // `require_role` parameter that could ask for (or restrict to) a
  // team/personal role.
  assert.deepEqual(
    [...parsed.searchParams.keys()].sort(),
    ['client_id', 'redirect_uri', 'response_type', 'state', 'token_access_type']
  );
  assert.equal(parsed.searchParams.has('scope'), false, 'no scope parameter: the grant is console-governed');
  assert.ok(!url.includes('scope'), 'the raw URL must not contain the word scope at all');
  for (const teamScope of TEAM_SCOPE_STRINGS) {
    assert.ok(!url.includes(teamScope), `authorize URL must not request ${teamScope}`);
  }
  assert.equal(parsed.searchParams.get('token_access_type'), 'offline', 'offline access is still requested');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
});

test('production redirect URI is exact and encoded exactly once', () => {
  const env = fakeEnv({ PUBLIC_WORKER_URL: PRODUCTION_ORIGIN, DROPBOX_APP_KEY: 'app-key' });
  assert.equal(dropboxRedirectUri(env), PRODUCTION_REDIRECT_URI);
  const url = authorizeUrl(env, { state: 'state-1' });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('redirect_uri'), PRODUCTION_REDIRECT_URI, 'decoding yields the exact callback URL');
  assert.match(
    url,
    /redirect_uri=https%3A%2F%2Fsonora-cloud\.nvidiacs03\.workers\.dev%2Fapi%2Fdropbox%2Fcallback/
  );
  assert.doesNotMatch(url, /%25/, 'redirect_uri must not be double-encoded');
});

test('Dropbox source contains no scope, team-scope, or role parameter and no logging', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const file of ['../src/services/dropbox.js', '../src/routes/dropbox.js']) {
    const text = readFileSync(join(here, file), 'utf8');
    assert.doesNotMatch(text, /\bscope\b/i, `${file} must not mention scopes`);
    for (const teamScope of ['team_data', 'team_info']) {
      assert.ok(!text.includes(teamScope), `${file} must not mention ${teamScope}`);
    }
    assert.doesNotMatch(text, /require_role|include_granted_scopes/, `${file} must not override the account role`);
    assert.ok(!text.includes('console.'), `${file} must not log anything (tokens must never reach logs)`);
  }
});

test('callback rejects unknown, expired, reused, and invalid states; denial creates nothing', async () => {
  // Unknown state.
  {
    const env = fakeEnv();
    const stub = stubFetch(async (url) => (url.includes('/sendMessage') ? telegramOk() : new Response('unexpected', { status: 500 })));
    try {
      const res = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?code=c&state=no-such-state'),
        env
      );
      assert.equal(res.status, 400);
      assert.equal(stub.calls.filter((c) => c.url.includes('oauth2/token')).length, 0, 'unknown state must not reach the exchange');
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 0);
    } finally {
      stub.restore();
    }
  }

  // Expired state is consumed and never exchanged.
  {
    const env = fakeEnv();
    await seedState(env, { state: 'expired-1', expiresInMs: -1000 });
    const stub = stubFetch(async (url) => (url.includes('/sendMessage') ? telegramOk() : new Response('unexpected', { status: 500 })));
    try {
      const res = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?code=c&state=expired-1'),
        env
      );
      assert.equal(res.status, 400);
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).n, 0);
      assert.equal(stub.calls.filter((c) => c.url.includes('oauth2/token')).length, 0);
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 0);
    } finally {
      stub.restore();
    }
  }

  // Reused state: a second callback with the same state fails and
  // creates no second account.
  {
    const env = fakeEnv({ DROPBOX_APP_KEY: 'app-key' });
    await seedState(env, { state: 'once-1' });
    const stub = stubFetch(async (url) => {
      if (url.includes('oauth2/token')) {
        return new Response(JSON.stringify({ refresh_token: 'refresh-once-1', account_id: 'dbid:once' }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sendMessage')) return telegramOk();
      return new Response('unexpected', { status: 500 });
    });
    try {
      const first = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?code=code-1&state=once-1'),
        env
      );
      assert.equal(first.status, 200);
      const replay = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?code=code-1&state=once-1'),
        env
      );
      assert.equal(replay.status, 400);
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 1);
    } finally {
      stub.restore();
    }
  }

  // Invalid states: empty state and missing code are rejected. A
  // missing code leaves the state row untouched (the lookup happens
  // only once both parameters are present).
  {
    const env = fakeEnv();
    await seedState(env, { state: 'valid-1' });
    const stub = stubFetch(async () => new Response('unexpected', { status: 500 }));
    try {
      const emptyState = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?code=c&state='),
        env
      );
      assert.equal(emptyState.status, 400);
      const missingCode = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?state=valid-1'),
        env
      );
      assert.equal(missingCode.status, 400);
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_states').first()).n, 1);
      assert.equal(stub.calls.length, 0, 'invalid callbacks must not call any external service');
    } finally {
      stub.restore();
    }
  }

  // Dropbox denial (error=access_denied, no code): rejected, no
  // account, no exchange. This pins current behavior: denial is a
  // generic 400 and the state simply expires.
  {
    const env = fakeEnv();
    await seedState(env, { state: 'denied-1' });
    const stub = stubFetch(async (url) => (url.includes('/sendMessage') ? telegramOk() : new Response('unexpected', { status: 500 })));
    try {
      const res = await handleDropboxCallback(
        new Request('https://sonora.test/api/dropbox/callback?error=access_denied&state=denied-1'),
        env
      );
      assert.equal(res.status, 400);
      assert.equal(stub.calls.filter((c) => c.url.includes('oauth2/token')).length, 0);
      assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM dropbox_accounts').first()).n, 0);
    } finally {
      stub.restore();
    }
  }
});

test('token exchange uses the same redirect_uri, requests no scopes, and leaks no token', async () => {
  const env = fakeEnv({ PUBLIC_WORKER_URL: PRODUCTION_ORIGIN, DROPBOX_APP_KEY: 'app-key' });
  const expected = new URL(authorizeUrl(env, { state: 'exchange-scope-1' })).searchParams.get('redirect_uri');
  assert.equal(expected, PRODUCTION_REDIRECT_URI);
  await seedState(env, { state: 'exchange-scope-1' });

  const bodies = [];
  const stub = stubFetch(async (url) => {
    if (url.includes('oauth2/token')) {
      return new Response(JSON.stringify({ refresh_token: 'refresh-exchange-SECRET', account_id: 'dbid:ex' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/sendMessage')) return telegramOk();
    return new Response('unexpected', { status: 500 });
  });
  // Capture the exchange body by re-stubbing through exchangeCode's
  // fetch: wrap the stub to record bodies before delegating.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('oauth2/token')) bodies.push(String(init.body ?? ''));
    return originalFetch(url, init);
  };
  try {
    const res = await handleDropboxCallback(
      new Request(`${PRODUCTION_ORIGIN}/api/dropbox/callback?code=code-scope-1&state=exchange-scope-1`),
      env
    );
    assert.equal(res.status, 200);
    assert.equal(bodies.length, 1);
    const exchanged = new URLSearchParams(bodies[0]);
    assert.equal(exchanged.get('redirect_uri'), expected, 'exchange must reuse the authorize-step redirect_uri');
    assert.equal(exchanged.get('grant_type'), 'authorization_code');
    assert.equal(exchanged.has('scope'), false, 'the exchange body must not request scopes either');
    assert.ok(!bodies[0].includes('team'), 'the exchange body must not mention team scopes');
    const text = await res.text();
    assert.ok(!text.includes('refresh-exchange-SECRET'), 'the callback response must never contain the refresh token');
    assert.ok(!text.includes('refresh'), 'the callback response must not mention refresh tokens');
    // The stored account is unverified until a later Verify: the
    // callback itself performs no account verification.
    const account = await env.DB.prepare('SELECT * FROM dropbox_accounts').first();
    assert.equal(account.health, 'unverified');
  } finally {
    globalThis.fetch = originalFetch;
    stub.restore();
  }
});

test('refresh token is encrypted at rest and decrypts back to the original', async () => {
  const env = fakeEnv();
  const plaintext = 'refresh-plaintext-ROUNDTRIP';
  const id1 = await storeAccount(env.DB, env, { label: 'A', refreshToken: plaintext });
  const id2 = await storeAccount(env.DB, env, { label: 'B', refreshToken: plaintext });
  const row1 = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id1).first();
  const row2 = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id2).first();
  for (const row of [row1, row2]) {
    assert.notEqual(row.refresh_token_enc, plaintext, 'ciphertext must differ from the plaintext token');
    assert.ok(row.refresh_token_iv, 'an IV must be stored alongside the ciphertext');
    assert.ok(!Object.values(row).join('|').includes(plaintext), 'no stored column may hold the plaintext token');
    assert.equal(await decrypt(row.refresh_token_enc, row.refresh_token_iv, env.TOKEN_ENCRYPTION_KEY), plaintext);
  }
  assert.notEqual(row1.refresh_token_enc, row2.refresh_token_enc, 'a random IV must make equal tokens encrypt differently');
  assert.notEqual(row1.refresh_token_iv, row2.refresh_token_iv);
});

test('token refresh succeeds, and failures recover safely without leaking the token', async () => {
  // Success: an expired cached token is refreshed, the new token is
  // persisted, and the refresh request carries no scope parameter.
  {
    const env = fakeEnv({ DROPBOX_APP_KEY: 'app-key', DROPBOX_APP_SECRET: 'app-secret-value' });
    const id = await storeAccount(env.DB, env, { label: 'R', refreshToken: 'refresh-plaintext-REFRESH' });
    await env.DB.prepare('UPDATE dropbox_accounts SET access_token = ?, access_expires_at = ? WHERE id = ?')
      .bind('stale-access-token', new Date(Date.now() - 1000).toISOString(), id)
      .run();
    const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
    const bodies = [];
    const stub = stubFetch(async (url, init) => {
      if (url.includes('oauth2/token')) {
        bodies.push(String(init.body ?? ''));
        return new Response(JSON.stringify({ access_token: 'fresh-access-ABC', expires_in: 3600 }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    try {
      const token = await getAccessToken(env.DB, env, account);
      assert.equal(token, 'fresh-access-ABC');
      assert.equal(bodies.length, 1);
      const refreshBody = new URLSearchParams(bodies[0]);
      assert.equal(refreshBody.get('grant_type'), 'refresh_token');
      assert.equal(refreshBody.get('refresh_token'), 'refresh-plaintext-REFRESH', 'the stored token must decrypt for the refresh call');
      assert.equal(refreshBody.has('scope'), false);
      const updated = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
      assert.equal(updated.access_token, 'fresh-access-ABC');
      assert.ok(Date.parse(updated.access_expires_at) > Date.now());
    } finally {
      stub.restore();
    }
  }

  // Failure: a 500 refresh is retryable, the stale token is left
  // untouched, and the error carries no token plaintext.
  {
    const env = fakeEnv();
    const id = await storeAccount(env.DB, env, { label: 'F', refreshToken: 'refresh-plaintext-FAIL' });
    await env.DB.prepare('UPDATE dropbox_accounts SET access_token = ?, access_expires_at = ? WHERE id = ?')
      .bind('stale-access-token', new Date(Date.now() - 1000).toISOString(), id)
      .run();
    const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
    const stub = stubFetch(async (url) => {
      if (url.includes('oauth2/token')) return new Response('upstream failure', { status: 500 });
      return new Response('unexpected', { status: 500 });
    });
    try {
      await assert.rejects(() => refreshAccessToken(env, account), (err) => {
        assert.ok(err instanceof DropboxError);
        assert.equal(err.retryable, true, '5xx refresh failures are retryable');
        assert.equal(err.status, 500);
        assert.ok(!err.message.includes('refresh-plaintext-FAIL'));
        return true;
      });
      await assert.rejects(() => getAccessToken(env.DB, env, account));
      const untouched = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
      assert.equal(untouched.access_token, 'stale-access-token', 'a failed refresh must not overwrite the cached token');
    } finally {
      stub.restore();
    }
  }

  // A 401 refresh is not retryable, and checkAccount turns it into a
  // safe health='error' outcome with no token in the stored error.
  {
    const env = fakeEnv();
    const id = await storeAccount(env.DB, env, { label: 'U', refreshToken: 'refresh-plaintext-401' });
    await env.DB.prepare('UPDATE dropbox_accounts SET access_token = ?, access_expires_at = ? WHERE id = ?')
      .bind('stale-access-token', new Date(Date.now() - 1000).toISOString(), id)
      .run();
    const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
    const stub = stubFetch(async (url) => {
      if (url.includes('oauth2/token')) return new Response('invalid_grant', { status: 401 });
      return new Response('unexpected', { status: 500 });
    });
    try {
      await assert.rejects(() => refreshAccessToken(env, account), (err) => err.retryable === false && err.status === 401);
      const result = await checkAccount(env.DB, env, account);
      assert.equal(result.ok, false);
      assert.ok(!String(result.error || '').includes('refresh-plaintext-401'));
      const checked = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(id).first();
      assert.equal(checked.health, 'error');
      assert.ok(!String(checked.health_error || '').includes('refresh-plaintext-401'));
    } finally {
      stub.restore();
    }
  }
});

test('re-upload overwrites the same Dropbox path and creates no duplicate storage row', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  const trackId = crypto.randomUUID();
  const path = dropboxAudioPath(trackId, 'mp3');
  assert.equal(path, `/SONORA/audio/${trackId}/original.mp3`, 'paths are root-relative, as Full Dropbox access assumes');

  const store = new Map();
  const apiArgs = [];
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/files/upload')) {
      const arg = JSON.parse(new Headers(init.headers || {}).get('dropbox-api-arg') || '{}');
      apiArgs.push(arg);
      store.set(arg.path, init.body);
      return new Response(JSON.stringify({ '.tag': 'file', path_lower: arg.path.toLowerCase(), size: init.body.length }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('unexpected', { status: 500 });
  });
  try {
    await uploadFile(env.DB, env, account, path, new Uint8Array([1, 2, 3]));
    await uploadFile(env.DB, env, account, path, new Uint8Array([4, 5]));
    assert.equal(apiArgs.length, 2);
    for (const arg of apiArgs) {
      assert.equal(arg.path, path);
      assert.equal(arg.mode, 'overwrite', 're-upload overwrites instead of creating a duplicate');
      assert.equal(arg.autorename, false);
    }
    assert.equal(store.size, 1, 'the same path holds exactly one object');
    assert.deepEqual([...store.get(path)], [4, 5], 'the second upload wins at the same path');

    await env.DB.prepare('INSERT INTO tracks (id, title, status) VALUES (?, ?, ?)')
      .bind(trackId, 'T', 'pending')
      .run();
    await recordDropboxObject(env.DB, { trackId, objectType: 'audio', accountId, path, sizeBytes: 3 });
    await recordDropboxObject(env.DB, { trackId, objectType: 'audio', accountId, path, sizeBytes: 2 });
    const rows = await env.DB.prepare('SELECT * FROM track_storage WHERE track_id = ?').bind(trackId).all();
    assert.equal(rows.results.length, 1, 'recording the same object twice must not duplicate the storage row');
    assert.equal(rows.results[0].state, 'stored');
    assert.equal(rows.results[0].size_bytes, 2);
  } finally {
    stub.restore();
  }
});

test('authorize URL, callback responses, and logs expose no tokens or secrets', async () => {
  const env = fakeEnv({
    PUBLIC_WORKER_URL: PRODUCTION_ORIGIN,
    DROPBOX_APP_KEY: 'app-key-scope-check',
    DROPBOX_APP_SECRET: 'app-secret-SCOPE-CHECK-VALUE',
    TOKEN_ENCRYPTION_KEY: 'encryption-key-SCOPE-CHECK-VALUE',
  });
  const url = authorizeUrl(env, { state: 'secret-check-1' });
  assert.ok(!url.includes('app-secret-SCOPE-CHECK-VALUE'));
  assert.ok(!url.includes('encryption-key-SCOPE-CHECK-VALUE'));
  assert.ok(url.includes('app-key-scope-check'), 'only the public app key belongs in the URL');

  // Spy on logging while the callback succeeds and while it fails:
  // the Dropbox route must not log at all, so no token can reach logs.
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(' ')); };
  const stub = stubFetch(async (requestUrl, init) => {
    if (requestUrl.includes('oauth2/token')) {
      if (String(init.body ?? '').includes('code=bad-code')) return new Response('bad', { status: 400 });
      return new Response(JSON.stringify({ refresh_token: 'refresh-LOG-SECRET', account_id: 'dbid:log' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (requestUrl.includes('/sendMessage')) return telegramOk();
    return new Response('unexpected', { status: 500 });
  });
  try {
    await seedState(env, { state: 'log-ok-1' });
    const okRes = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=good-code&state=log-ok-1'),
      env
    );
    assert.equal(okRes.status, 200);
    assert.ok(!(await okRes.text()).includes('refresh-LOG-SECRET'));

    await seedState(env, { state: 'log-bad-1' });
    const badRes = await handleDropboxCallback(
      new Request('https://sonora.test/api/dropbox/callback?code=bad-code&state=log-bad-1'),
      env
    );
    assert.equal(badRes.status, 400);
    const badText = await badRes.text();
    assert.ok(!badText.includes('refresh'));
    assert.ok(!badText.includes('token'), 'failure responses stay generic');

    assert.equal(logged.length, 0, 'the Dropbox callback must not log anything');
    assert.ok(!logged.join('\n').includes('refresh-LOG-SECRET'));
    assert.ok(!logged.join('\n').includes('app-secret-SCOPE-CHECK-VALUE'));
    assert.ok(!logged.join('\n').includes('encryption-key-SCOPE-CHECK-VALUE'));
  } finally {
    console.error = originalError;
    stub.restore();
  }

  // exchangeCode itself sends credentials only in the server-side
  // POST body, never in a URL or a response.
  const bodies = [];
  const stub2 = stubFetch(async (requestUrl, init) => {
    bodies.push({ url: requestUrl, body: String(init.body ?? '') });
    return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', account_id: 'dbid:x' }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  try {
    await exchangeCode(env, 'code-1', PRODUCTION_REDIRECT_URI);
    assert.equal(bodies.length, 1);
    assert.ok(!bodies[0].url.includes('app-secret-SCOPE-CHECK-VALUE'));
    assert.ok(!bodies[0].url.includes('code-1'), 'the authorization code must not appear in a URL');
    assert.equal(new URLSearchParams(bodies[0].body).get('redirect_uri'), PRODUCTION_REDIRECT_URI);
  } finally {
    stub2.restore();
  }
});
