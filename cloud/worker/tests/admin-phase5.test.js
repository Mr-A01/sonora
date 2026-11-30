/**
 * Phase 5: admin dashboard completeness, library validation parity with the
 * Telegram edit flow, admin draft review, Dropbox disconnect/verify, OAuth
 * callback, and session/CSRF/origin/lockout security. All provider calls
 * are stubbed; nothing here talks to Telegram, Dropbox, or Cloudflare.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { hashPassword, sha256Hex } from '../src/lib/crypto.js';

async function createAdmin(env, username = 'admin', password = 'correct horse battery') {
  const { hash, salt, iterations } = await hashPassword(password);
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO admins (id, username, password_hash, salt, iterations) VALUES (?, ?, ?, ?, ?)')
    .bind(id, username, hash, salt, iterations)
    .run();
  return { id, username, password };
}

function originHeaders(extra = {}) {
  return { origin: 'https://mhdlabs.github.io', ...extra };
}

async function login(env, creds) {
  const res = await worker.fetch(
    new Request('https://sonora.test/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...originHeaders() },
      body: JSON.stringify(creds),
    }),
    env
  );
  const body = await res.json();
  const header = res.headers.get('set-cookie') || '';
  const cookie = header
    .split(',')
    .map((c) => c.trim().split(';')[0])
    .filter((c) => c.startsWith('sonora_session=') || c.startsWith('sonora_csrf='))
    .join('; ');
  return { res, body, cookie };
}

async function authed(env) {
  const creds = await createAdmin(env);
  const { body, cookie } = await login(env, creds);
  assert.equal(body.ok, true);
  return { headers: { cookie, ...originHeaders(), 'x-csrf-token': body.csrfToken, 'content-type': 'application/json' } };
}

async function seedDraft(env, { id, status = 'awaiting_review', metadata = null, trackStatus = 'processing' } = {}) {
  const draftId = id || crypto.randomUUID();
  // Unique source message per draft: drafts(chat_id, message_id) is UNIQUE.
  const messageId = Math.floor(Math.random() * 1_000_000_000) + 1;
  const meta =
    metadata ||
    JSON.stringify({
      fields: {
        title: { value: 'Draft Song', provenance: 'user-confirmed' },
        artist: { value: 'Draft Artist', provenance: 'extracted' },
      },
      duration_seconds: 200,
    });
  await env.DB.prepare(
    `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key)
     VALUES (?, '777001', 'file-1', '777001', ?, 'telegram_dm', ?, ?, ?)`
  )
    .bind(draftId, messageId, status, meta, `upd-${draftId}`)
    .run();
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, dropbox_account_id, dropbox_path)
     VALUES (?, 'Draft Song', 'Draft Artist', ?, 200, 'acct-1', ?)`
  )
    .bind(draftId, trackStatus, `/SONORA/audio/${draftId}/original.mp3`)
    .run();
  return draftId;
}

// --- Dashboard ---

test('dashboard reports drafts, storage totals, dropbox summary, and recent errors without secrets', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const acctA = await seedDropboxAccount(env.DB, { label: 'A' });
  const acctB = await seedDropboxAccount(env.DB, { label: 'B' });
  await env.DB.prepare(`UPDATE dropbox_accounts SET account_id='dbid:a', display_name='Acc A', last_verified_at='2026-11-30T00:00:00Z' WHERE id=?`)
    .bind(acctA)
    .run();
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, title, status) VALUES (?, 'T', 'ready')`).bind(trackId).run();
  for (const [account, size, state] of [
    [acctA, 1000, 'stored'],
    [acctA, 2000, 'stored'],
    [acctB, 500, 'stored'],
    [acctB, 9999, 'deleted'],
  ]) {
    await env.DB.prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, state, size_bytes, idempotency_key)
       VALUES (?, 'dropbox', ?, 'audio', ?, ?, ?, ?)`
    )
      .bind(trackId, `/p/${account}-${size}`, account, state, size, `k-${account}-${size}`)
      .run();
  }
  await seedDraft(env, { status: 'awaiting_review' });
  await seedDraft(env, { status: 'failed' });
  for (let i = 0; i < 25; i++) {
    await env.DB.prepare(`INSERT INTO error_log (id, category, stage, message) VALUES (?, 'c', 's', ?)`)
      .bind(crypto.randomUUID(), `err-${i}`)
      .run();
  }
  const res = await worker.fetch(new Request('https://sonora.test/api/admin/dashboard', { headers }), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('dbx-test-token'), 'access token must not leak into the dashboard');
  assert.ok(!text.includes('refresh_token'), 'no token fields in the dashboard');
  const body = JSON.parse(text);
  assert.equal(body.drafts.awaiting_review, 1);
  assert.equal(body.drafts.failed, 1);
  assert.equal(body.storage.objects, 3);
  assert.equal(body.storage.bytes, 3500);
  assert.equal(body.storage.by_account.length, 2);
  const summary = body.dropbox.find((a) => a.id === acctA);
  assert.equal(summary.account_id, 'dbid:a');
  assert.equal(summary.display_name, 'Acc A');
  assert.equal(summary.last_verified_at, '2026-11-30T00:00:00Z');
  assert.equal(body.errors.length, 20, 'error list is bounded');
});

// --- Library validation parity ---

test('track edits follow the Telegram edit rules: year range, lengths, control chars, NFC', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, title, status) VALUES (?, 'x', 'ready')`).bind(trackId).run();
  const patch = (body) =>
    worker.fetch(new Request(`https://sonora.test/api/admin/tracks/${trackId}`, { method: 'PATCH', headers, body: JSON.stringify(body) }), env);

  assert.equal((await patch({ year: 2101 })).status, 400, 'year above 2100 rejected');
  assert.equal((await patch({ year: 1899 })).status, 400, 'year below 1900 rejected');
  assert.equal((await patch({ year: 'not-a-year' })).status, 400, 'non-numeric year rejected');
  assert.equal((await patch({ title: 'a'.repeat(201) })).status, 400, 'overlong title rejected, not truncated');
  assert.equal((await patch({ genre: 'g'.repeat(81) })).status, 400, 'overlong genre rejected');
  assert.equal((await patch({ title: 'bad\u0001title' })).status, 400, 'control characters rejected');
  assert.equal((await patch({ duration_seconds: -1 })).status, 400, 'negative duration rejected');
  assert.equal((await patch({ language: 'l'.repeat(81) })).status, 400, 'overlong language rejected');

  const decomposed = 'سلا\u0654م'; // Persian word with a combining mark
  const ok = await patch({ title: decomposed, year: 2026 });
  assert.equal(ok.status, 200);
  const row = await env.DB.prepare('SELECT title, year FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(row.title, decomposed.normalize('NFC'), 'stored value is NFC-normalized');
  assert.equal(row.year, 2026);
});

test('track edit, lyrics edit, and retry return 404 for a missing track', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const missing = crypto.randomUUID();
  const patch = await worker.fetch(
    new Request(`https://sonora.test/api/admin/tracks/${missing}`, { method: 'PATCH', headers, body: JSON.stringify({ title: 'x' }) }),
    env
  );
  assert.equal(patch.status, 404);
  const lyrics = await worker.fetch(
    new Request(`https://sonora.test/api/admin/tracks/${missing}/lyrics`, { method: 'PUT', headers, body: JSON.stringify({ text: 'la' }) }),
    env
  );
  assert.equal(lyrics.status, 404);
  const retry = await worker.fetch(
    new Request(`https://sonora.test/api/admin/tracks/${missing}/retry`, { method: 'POST', headers }),
    env
  );
  assert.equal(retry.status, 404);
});

test('lyrics edits reject control characters and overlong text', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, title, status) VALUES (?, 'x', 'ready')`).bind(trackId).run();
  const put = (text) =>
    worker.fetch(
      new Request(`https://sonora.test/api/admin/tracks/${trackId}/lyrics`, { method: 'PUT', headers, body: JSON.stringify({ text }) }),
      env
    );
  assert.equal((await put('bad\u0007lyrics')).status, 400);
  assert.equal((await put('x'.repeat(20001))).status, 400);
  assert.equal((await put('clean lyrics')).status, 200);
});

// --- Admin drafts ---

test('admin drafts list shows awaiting_review and failed only', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const a = await seedDraft(env, { status: 'awaiting_review' });
  const b = await seedDraft(env, { status: 'failed' });
  await seedDraft(env, { status: 'received' });
  const res = await worker.fetch(new Request('https://sonora.test/api/admin/drafts', { headers }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(
    body.drafts.map((d) => d.id).sort(),
    [a, b].sort()
  );
  assert.equal(body.drafts.find((d) => d.id === a).metadata.fields.title.value, 'Draft Song');
  const filtered = await worker.fetch(new Request('https://sonora.test/api/admin/drafts?status=failed', { headers }), env);
  assert.deepEqual((await filtered.json()).drafts.map((d) => d.id), [b]);
  const bad = await worker.fetch(new Request('https://sonora.test/api/admin/drafts?status=published', { headers }), env);
  assert.equal(bad.status, 400);
});

test('admin approve publishes the stored draft and it appears in the manifest', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const draftId = await seedDraft(env, { status: 'awaiting_review' });
  const res = await worker.fetch(
    new Request(`https://sonora.test/api/admin/drafts/${draftId}/approve`, { method: 'POST', headers }),
    env
  );
  assert.equal(res.status, 200);
  const draft = await env.DB.prepare('SELECT status FROM drafts WHERE id = ?').bind(draftId).first();
  assert.equal(draft.status, 'published');
  const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
  assert.equal(manifest.tracks.length, 1);
  assert.equal(manifest.tracks[0].id, draftId);
  assert.equal(manifest.tracks[0].title, 'Draft Song');
});

test('admin approve of a failed draft is rejected without publishing', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const draftId = await seedDraft(env, { status: 'failed' });
  const res = await worker.fetch(
    new Request(`https://sonora.test/api/admin/drafts/${draftId}/approve`, { method: 'POST', headers }),
    env
  );
  assert.equal(res.status, 409);
  const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
  assert.equal(manifest.tracks.length, 0);
});

test('admin discard deletes the draft files from Dropbox via the state machine', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const store = new Map();
  const ext = stubExternal({ dropboxStore: store });
  try {
    const accountId = await seedDropboxAccount(env.DB, { label: 'A' });
    const draftId = crypto.randomUUID();
    const audioPath = `/SONORA/audio/${draftId}/original.mp3`;
    store.set(audioPath, { bytes: new Uint8Array([1, 2, 3]) });
    await env.DB.prepare(
      `INSERT INTO drafts (id, owner_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key)
       VALUES (?, '777001', '777001', 11, 'telegram_dm', 'awaiting_review', '{}', ?)`
    )
      .bind(draftId, `upd-${draftId}`)
      .run();
    await env.DB.prepare(
      `INSERT INTO tracks (id, title, status, dropbox_account_id, dropbox_path) VALUES (?, 'D', 'processing', ?, ?)`
    )
      .bind(draftId, accountId, audioPath)
      .run();
    await env.DB.prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, state, size_bytes, idempotency_key)
       VALUES (?, 'dropbox', ?, 'audio', ?, 'stored', 3, ?)`
    )
      .bind(draftId, audioPath, accountId, `k-${draftId}`)
      .run();
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/discard`, { method: 'POST', headers }),
      env
    );
    assert.equal(res.status, 200);
    assert.equal(store.has(audioPath), false, 'discard must delete the stored file');
    const draft = await env.DB.prepare('SELECT status FROM drafts WHERE id = ?').bind(draftId).first();
    assert.equal(draft.status, 'discarded');
  } finally {
    ext.restore();
  }
});

test('draft admin routes require auth and CSRF', async () => {
  const env = fakeEnv();
  const draftId = await seedDraft(env, { status: 'awaiting_review' });
  const anon = await worker.fetch(new Request('https://sonora.test/api/admin/drafts'), env);
  assert.equal(anon.status, 401);
  const { headers, cookie } = await (async () => {
    const creds = await createAdmin(env);
    const logged = await login(env, creds);
    return { headers: logged, cookie: logged.cookie };
  })();
  void headers;
  const noCsrf = await worker.fetch(
    new Request(`https://sonora.test/api/admin/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: { cookie, ...originHeaders() },
    }),
    env
  );
  assert.equal(noCsrf.status, 403);
});

// --- Dropbox management ---

test('dropbox accounts list includes identity columns and no tokens', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const id = await seedDropboxAccount(env.DB, { label: 'Main' });
  await env.DB.prepare(`UPDATE dropbox_accounts SET account_id='dbid:9', display_name='Main Acc', last_verified_at='2026-11-29T00:00:00Z' WHERE id=?`)
    .bind(id)
    .run();
  const res = await worker.fetch(new Request('https://sonora.test/api/admin/dropbox/accounts', { headers }), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('dbx-test-token'));
  assert.ok(!text.includes('refresh_token'));
  const body = JSON.parse(text);
  assert.equal(body.accounts[0].account_id, 'dbid:9');
  assert.equal(body.accounts[0].display_name, 'Main Acc');
  assert.equal(body.accounts[0].last_verified_at, '2026-11-29T00:00:00Z');
});

test('disconnect disables the account but deletes no files and keeps storage rows', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const store = new Map();
  const ext = stubExternal({ dropboxStore: store });
  try {
    const accountId = await seedDropboxAccount(env.DB, { label: 'A' });
    const audioPath = '/SONORA/audio/t1/original.mp3';
    store.set(audioPath, { bytes: new Uint8Array([9, 9]) });
    await env.DB.prepare(`INSERT INTO tracks (id, title, status, dropbox_account_id, dropbox_path) VALUES ('t1', 'T', 'ready', ?, ?)`)
      .bind(accountId, audioPath)
      .run();
    await env.DB.prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, state, size_bytes, idempotency_key)
       VALUES ('t1', 'dropbox', ?, 'audio', ?, 'stored', 2, 'k-t1')`
    )
      .bind(audioPath, accountId)
      .run();
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/admin/dropbox/accounts/${accountId}/disconnect`, { method: 'POST', headers }),
      env
    );
    assert.equal(res.status, 200);
    const account = await env.DB.prepare('SELECT enabled, access_token FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
    assert.equal(account.enabled, 0);
    assert.equal(account.access_token, null);
    assert.equal(store.has(audioPath), true, 'disconnect must not delete Dropbox files');
    const row = await env.DB.prepare('SELECT state FROM track_storage WHERE track_id = ?').bind('t1').first();
    assert.equal(row.state, 'stored', 'storage rows are untouched by disconnect');
    const missing = await worker.fetch(
      new Request('https://sonora.test/api/admin/dropbox/accounts/nope/disconnect', { method: 'POST', headers }),
      env
    );
    assert.equal(missing.status, 404);
  } finally {
    ext.restore();
  }
});

test('verify re-runs the account check and updates last_verified_at', async () => {
  const env = fakeEnv();
  const { headers } = await authed(env);
  const ext = stubExternal({});
  try {
    const accountId = await seedDropboxAccount(env.DB, { label: 'A' });
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/admin/dropbox/accounts/${accountId}/verify`, { method: 'POST', headers }),
      env
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const account = await env.DB.prepare('SELECT health, account_id, display_name, last_verified_at FROM dropbox_accounts WHERE id = ?')
      .bind(accountId)
      .first();
    assert.equal(account.health, 'healthy');
    assert.equal(account.account_id, 'dbid:test-account');
    assert.equal(account.display_name, 'Test Account');
    assert.ok(account.last_verified_at, 'verification timestamp recorded');
  } finally {
    ext.restore();
  }
});

test('dropbox OAuth callback stores an encrypted account and rejects bad or expired state', async () => {
  const env = fakeEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'sl.access', refresh_token: 'sl.refresh-token-value', account_id: 'dbid:cb' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return originalFetch(url);
  };
  try {
    const state = 'state-ok';
    await env.DB.prepare('INSERT INTO oauth_states (state, admin_id, expires_at) VALUES (?, ?, ?)')
      .bind(state, 'admin-1', new Date(Date.now() + 600_000).toISOString())
      .run();
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/admin/dropbox/callback?code=authcode&state=${state}`, { method: 'GET' }),
      env
    );
    assert.equal(res.status, 200);
    const row = await env.DB.prepare('SELECT label, refresh_token_enc FROM dropbox_accounts').first();
    assert.ok(row, 'account stored');
    assert.equal(row.label, 'dbid:cb');
    assert.notEqual(row.refresh_token_enc, 'sl.refresh-token-value', 'refresh token encrypted at rest');

    const unknown = await worker.fetch(
      new Request('https://sonora.test/api/admin/dropbox/callback?code=x&state=nope', { method: 'GET' }),
      env
    );
    assert.equal(unknown.status, 400);
    const expiredState = 'state-old';
    await env.DB.prepare('INSERT INTO oauth_states (state, admin_id, expires_at) VALUES (?, ?, ?)')
      .bind(expiredState, 'admin-1', new Date(Date.now() - 1000).toISOString())
      .run();
    const expired = await worker.fetch(
      new Request(`https://sonora.test/api/admin/dropbox/callback?code=x&state=${expiredState}`, { method: 'GET' }),
      env
    );
    assert.equal(expired.status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- Security ---

test('tampered, expired, and revoked sessions are rejected', async () => {
  const env = fakeEnv();
  const { id: adminId } = await createAdmin(env);
  const token = 'test-session-token-value';
  const csrf = 'test-csrf-token-value';
  async function insertSession({ expiresAt, revokedAt = null }) {
    await env.DB.prepare('INSERT INTO sessions (id, admin_id, token_hash, csrf_hash, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), adminId, await sha256Hex(token), await sha256Hex(csrf), expiresAt, revokedAt)
      .run();
  }
  const me = (cookie) => worker.fetch(new Request('https://sonora.test/api/admin/me', { headers: { cookie, ...originHeaders() } }), env);

  assert.equal((await me('sonora_session=someone-elses-token')).status, 401, 'tampered session rejected');

  await insertSession({ expiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await me(`sonora_session=${token}`)).status, 401, 'expired session rejected');
  await env.DB.prepare('DELETE FROM sessions').run();

  await insertSession({ expiresAt: new Date(Date.now() + 3600_000).toISOString(), revokedAt: new Date().toISOString() });
  assert.equal((await me(`sonora_session=${token}`)).status, 401, 'revoked session rejected');
  await env.DB.prepare('DELETE FROM sessions').run();

  await insertSession({ expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal((await me(`sonora_session=${token}`)).status, 200, 'live session accepted');
});

test('state-changing admin requests from a non-allowlisted origin are refused', async () => {
  const env = fakeEnv();
  const creds = await createAdmin(env);
  const { body, cookie } = await login(env, creds);
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, title, status) VALUES (?, 'x', 'ready')`).bind(trackId).run();
  const res = await worker.fetch(
    new Request(`https://sonora.test/api/admin/tracks/${trackId}`, {
      method: 'PATCH',
      headers: { cookie, origin: 'https://evil.example', 'x-csrf-token': body.csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'evil' }),
    }),
    env
  );
  assert.equal(res.status, 403);
  const row = await env.DB.prepare('SELECT title FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(row.title, 'x', 'rejected request changed nothing');
});

test('login locks out after repeated failures, including with the right password', async () => {
  const env = fakeEnv();
  const creds = await createAdmin(env);
  for (let i = 0; i < 10; i++) {
    const bad = await login(env, { username: 'admin', password: 'wrong' });
    assert.equal(bad.res.status, 401);
  }
  const locked = await login(env, creds);
  assert.equal(locked.res.status, 429);
});

test('malformed JSON to an admin route returns 400, not 500', async () => {
  const env = fakeEnv();
  await createAdmin(env);
  const res = await worker.fetch(
    new Request('https://sonora.test/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...originHeaders() },
      body: '{not json',
    }),
    env
  );
  assert.equal(res.status, 400);
});
