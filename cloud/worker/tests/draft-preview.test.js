/**
 * Authenticated draft preview (admin session) and signed owner preview
 * URLs. All provider calls are stubbed: Dropbox download is a
 * Range-aware fake, Telegram is never called here except to drive one
 * draft to awaiting_review for the preview-button check.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { hashPassword, sha256Hex } from '../src/lib/crypto.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { createDraftPreviewUrl, signDraftPreview, verifyDraftPreviewUrl } from '../src/services/preview.js';
import { previewKeyboard } from '../src/services/drafts.js';

const OWNER = 777001;
const OTHER_OWNER = 888002;
const SECRET = 'secret-token-abcdefghijklmnop';
const AUDIO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const COVER = new Uint8Array([9, 9, 9, 9]);

async function seedPreviewDraft(env, { status = 'awaiting_review', source = 'telegram_dm', ownerId = OWNER } = {}) {
  const accountId = await seedDropboxAccount(env.DB);
  const draftId = crypto.randomUUID();
  const audioPath = `/SONORA/audio/${draftId}/original.mp3`;
  const coverPath = `/SONORA/covers/${draftId}/cover.jpg`;
  await env.DB.prepare(
    `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key)
     VALUES (?, ?, 'file-1', ?, 11, ?, ?, '{}', ?)`
  )
    .bind(draftId, String(ownerId), String(ownerId), source, status, `upd-${draftId}`)
    .run();
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, dropbox_account_id, dropbox_path, dropbox_cover_account_id, dropbox_cover_path)
     VALUES (?, 'Draft Song', 'Draft Artist', 'processing', 200, ?, ?, ?, ?)`
  )
    .bind(draftId, accountId, audioPath, accountId, coverPath)
    .run();
  for (const [path, type, bytes] of [
    [audioPath, 'audio', AUDIO],
    [coverPath, 'cover', COVER],
  ]) {
    await env.DB.prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, content_type, state, size_bytes, idempotency_key)
       VALUES (?, 'dropbox', ?, ?, ?, ?, 'stored', ?, ?)`
    )
      .bind(draftId, path, type, accountId, type === 'audio' ? 'audio/mpeg' : 'image/jpeg', bytes.length, `k-${draftId}-${type}`)
      .run();
  }
  const store = new Map([
    [audioPath, { bytes: AUDIO }],
    [coverPath, { bytes: COVER }],
  ]);
  return { accountId, draftId, audioPath, coverPath, store };
}

async function createAdmin(env, username = 'admin', password = 'correct horse battery') {
  const { hash, salt, iterations } = await hashPassword(password);
  await env.DB.prepare('INSERT INTO admins (id, username, password_hash, salt, iterations) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), username, hash, salt, iterations)
    .run();
  return { username, password };
}

async function login(env, creds) {
  const res = await worker.fetch(
    new Request('https://sonora.test/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://mhdlabs.github.io' },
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

async function authedHeaders(env) {
  const creds = await createAdmin(env);
  const { body, cookie } = await login(env, creds);
  assert.equal(body.ok, true);
  return { cookie, 'x-csrf-token': body.csrfToken, origin: 'https://mhdlabs.github.io' };
}

function signedUrl(env, draftId, { exp, sig } = {}) {
  const q = exp != null && sig != null ? `?exp=${exp}&sig=${sig}` : '';
  return `https://sonora.test/api/preview/${draftId}${q}`;
}

async function signedLink(env, draft, ownerId = OWNER, expOffset = 3600) {
  const exp = Math.floor(Date.now() / 1000) + expOffset;
  const sig = await signDraftPreview(env, draft.id, ownerId, exp);
  return { exp, sig };
}

// --- Admin preview ---

test('admin preview requires a session: anonymous, tampered, and expired sessions are rejected', async () => {
  const env = fakeEnv();
  const { draftId, store } = await seedPreviewDraft(env);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const anon = await worker.fetch(new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`), env);
    assert.equal(anon.status, 401);

    const tampered = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, {
        headers: { cookie: 'sonora_session=someone-elses-token' },
      }),
      env
    );
    assert.equal(tampered.status, 401, 'a session token with no D1 row is rejected');

    // Expired session row.
    const creds = await createAdmin(env, 'admin2');
    void creds;
    const admin = await env.DB.prepare('SELECT id FROM admins LIMIT 1').first();
    const token = 'expired-session-token';
    await env.DB.prepare('INSERT INTO sessions (id, admin_id, token_hash, csrf_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), admin.id, await sha256Hex(token), await sha256Hex('csrf'), new Date(Date.now() - 1000).toISOString())
      .run();
    const expired = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, {
        headers: { cookie: `sonora_session=${token}` },
      }),
      env
    );
    assert.equal(expired.status, 401, 'an expired session is rejected');
  } finally {
    stub.restore();
  }
});

test('admin preview streams audio and cover with Range, HEAD, and 416, without leaking tokens', async () => {
  const env = fakeEnv();
  const headers = await authedHeaders(env);
  const { draftId, store } = await seedPreviewDraft(env);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const full = await worker.fetch(new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { headers }), env);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(new Uint8Array(await full.arrayBuffer()), AUDIO);
    assert.ok(![...full.headers.entries()].join('\n').match(/bearer|dbx-test-token/i), 'no token material in headers');

    const ranged = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { headers, headers: { ...headers, range: 'bytes=2-5' } }),
      env
    );
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/8');
    assert.deepEqual(new Uint8Array(await ranged.arrayBuffer()), new Uint8Array([3, 4, 5, 6]));

    const head = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { method: 'HEAD', headers }),
      env
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '8');
    assert.equal(await head.text(), '', 'HEAD returns headers without a body');

    const bad = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { headers: { ...headers, range: 'bytes=20-30' } }),
      env
    );
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), 'bytes */8');

    const cover = await worker.fetch(new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview/cover`, { headers }), env);
    assert.equal(cover.status, 200);
    assert.equal(cover.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(new Uint8Array(await cover.arrayBuffer()), COVER);
  } finally {
    stub.restore();
  }
});

test('admin preview 404s for a missing draft and for published/discarded drafts', async () => {
  const env = fakeEnv();
  const headers = await authedHeaders(env);
  const { draftId, store } = await seedPreviewDraft(env);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const missing = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${crypto.randomUUID()}/preview`, { headers }),
      env
    );
    assert.equal(missing.status, 404);

    for (const status of ['published', 'discarded']) {
      await env.DB.prepare('UPDATE drafts SET status = ? WHERE id = ?').bind(status, draftId).run();
      const res = await worker.fetch(new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { headers }), env);
      assert.equal(res.status, 404, `${status} drafts must not preview through the admin path`);
    }
  } finally {
    stub.restore();
  }
});

// --- Signed preview ---

test('signed preview streams with Range and HEAD, and rejects expired, tampered, missing, and wrong-owner links with 404', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const { draftId, store } = await seedPreviewDraft(env);
  const draft = await getDraft(env.DB, draftId);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const { exp, sig } = await signedLink(env, draft);
    const full = await worker.fetch(new Request(signedUrl(env, draftId, { exp, sig })), env);
    assert.equal(full.status, 200);
    assert.deepEqual(new Uint8Array(await full.arrayBuffer()), AUDIO);

    const ranged = await worker.fetch(
      new Request(signedUrl(env, draftId, { exp, sig }), { headers: { range: 'bytes=2-5' } }),
      env
    );
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/8');

    const head = await worker.fetch(new Request(signedUrl(env, draftId, { exp, sig }), { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');

    const badRange = await worker.fetch(
      new Request(signedUrl(env, draftId, { exp, sig }), { headers: { range: 'bytes=99-' } }),
      env
    );
    assert.equal(badRange.status, 416);

    const cover = await worker.fetch(new Request(`https://sonora.test/api/preview/${draftId}/cover?exp=${exp}&sig=${sig}`), env);
    assert.equal(cover.status, 200);
    assert.deepEqual(new Uint8Array(await cover.arrayBuffer()), COVER);

    // Expired: signed 10 seconds in the past.
    const expiredLink = await signedLink(env, draft, OWNER, -10);
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, expiredLink)), env)).status, 404);

    // Expiry beyond the 1-hour maximum.
    const tooFar = await signedLink(env, draft, OWNER, 3601);
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, tooFar)), env)).status, 404);

    // Tampered signature (last hex digit flipped).
    const tamperedSig = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, { exp, sig: tamperedSig })), env)).status, 404);

    // Wrong owner: signed for another allowlisted user, not this draft's owner.
    const wrongOwner = await signedLink(env, draft, OTHER_OWNER);
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, wrongOwner)), env)).status, 404);

    // Missing params and missing draft: the same generic 404.
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId)), env)).status, 404);
    assert.equal((await worker.fetch(new Request(signedUrl(env, crypto.randomUUID(), { exp, sig })), env)).status, 404);
    const missingBody = await (await worker.fetch(new Request(signedUrl(env, crypto.randomUUID(), { exp, sig })), env)).json();
    assert.equal(missingBody.error.code, 'not_found');
  } finally {
    stub.restore();
  }
});

test('signed preview 404s for published and discarded drafts, and never for direct-upload drafts', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const { draftId, store } = await seedPreviewDraft(env);
  const draft = await getDraft(env.DB, draftId);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const { exp, sig } = await signedLink(env, draft);
    for (const status of ['published', 'discarded']) {
      await env.DB.prepare('UPDATE drafts SET status = ? WHERE id = ?').bind(status, draftId).run();
      assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, { exp, sig })), env)).status, 404);
    }
    await env.DB.prepare("UPDATE drafts SET status = 'awaiting_review', source = 'direct_upload', owner_id = 'admin:admin' WHERE id = ?")
      .bind(draftId)
      .run();
    const adminDraft = await getDraft(env.DB, draftId);
    const adminLink = await signedLink(env, adminDraft, 'admin:admin');
    assert.equal((await worker.fetch(new Request(signedUrl(env, draftId, adminLink)), env)).status, 404);
    await assert.rejects(
      () => createDraftPreviewUrl(env, adminDraft, 'admin:admin'),
      /admin-only/
    );
  } finally {
    stub.restore();
  }
});

test('createDraftPreviewUrl returns an absolute URL with a valid origin and a relative path with the placeholder', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const { draftId } = await seedPreviewDraft(env);
  const draft = await getDraft(env.DB, draftId);
  const absolute = await createDraftPreviewUrl(env, draft, OWNER, { nowSeconds: 1_700_000_000 });
  assert.match(absolute, /^https:\/\/sonora-cloud\.test\.workers\.dev\/api\/preview\//);
  assert.match(absolute, /exp=1700003600&sig=[0-9a-f]{64}/);
  assert.equal(await verifyDraftPreviewUrl(env, draft, {
    exp: '1700003600',
    sig: absolute.split('sig=')[1],
    nowSeconds: 1_700_000_000,
  }), true);

  const relative = await createDraftPreviewUrl(
    { ...env, PUBLIC_WORKER_URL: 'https://sonora-cloud.example.workers.dev' },
    draft,
    OWNER,
    { nowSeconds: 1_700_000_000 }
  );
  assert.match(relative, /^\/api\/preview\//, 'placeholder origin yields a relative path, never a guessed URL');

  // Missing webhook secret: no signature can be issued.
  await assert.rejects(() => createDraftPreviewUrl({ ...env, TELEGRAM_WEBHOOK_SECRET: undefined }, draft, OWNER), /TELEGRAM_WEBHOOK_SECRET/);
});

test('previewKeyboard without a URL is unchanged; with one it adds only a url button', () => {
  const id = crypto.randomUUID();
  const plain = previewKeyboard(id);
  assert.deepEqual(
    plain.inline_keyboard.flat().map((b) => b.callback_data).sort(),
    [`sonora:${id}:approve`, `sonora:${id}:discard`, `sonora:${id}:edit_lyrics`, `sonora:${id}:edit_meta`].sort()
  );
  const withUrl = previewKeyboard(id, { previewUrl: 'https://example.invalid/api/preview/x?exp=1&sig=abc' });
  const urlButtons = withUrl.inline_keyboard.flat().filter((b) => b.url);
  assert.equal(urlButtons.length, 1);
  assert.equal(urlButtons[0].text, 'Preview audio');
  assert.ok(withUrl.inline_keyboard.flat().every((b) => !b.url || !b.callback_data), 'url buttons carry no callback data');
});

// --- Public route boundary ---

test('a draft track is never streamable via the public media route', async () => {
  const env = fakeEnv();
  const { draftId, store } = await seedPreviewDraft(env);
  const stub = stubExternal({ dropboxStore: store });
  try {
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${draftId}`), env);
    assert.equal(res.status, 404, 'drafts are not ready tracks');
    const cover = await worker.fetch(new Request(`https://sonora.test/api/media/${draftId}/cover`), env);
    assert.equal(cover.status, 404);
    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.deepEqual(manifest.tracks, []);
  } finally {
    stub.restore();
  }
});

// --- Preview button on the Telegram preview message ---

test('the Telegram preview message carries a working signed Preview audio button alongside the keyboard', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER},${OTHER_OWNER}` });
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora', cover: makeJpeg() } });
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    const update = {
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: OWNER },
        chat: { id: OWNER, type: 'private' },
        audio: {
          file_id: 'file-10', file_unique_id: 'uniq-10', duration: 200, file_size: bytes.length,
          mime_type: 'audio/mpeg', file_name: 'Aurora - Night Signal.mp3', title: 'Night Signal', performer: 'Aurora',
        },
      },
    };
    const body = await (
      await worker.fetch(
        new Request('https://sonora.test/api/telegram/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
          body: JSON.stringify(update),
        }),
        env
      )
    ).json();
    assert.ok(body.jobId && body.draftId);
    const calls = { acked: 0 };
    await worker.queue(
      { messages: [{ body: { jobId: body.jobId, draftId: body.draftId }, ack() { calls.acked++; }, retry() {} }] },
      env
    );
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'awaiting_review');
    const send = stub.requests.find(
      (r) => r.url.includes('/sendMessage') && (r.body?.text || '').includes('Draft preview')
    );
    assert.ok(send, 'a preview message must be sent');
    const buttons = send.body.reply_markup.inline_keyboard.flat();
    const urlButton = buttons.find((b) => b.url);
    assert.ok(urlButton, 'a Preview audio url button must be present');
    assert.equal(urlButton.text, 'Preview audio');
    assert.match(urlButton.url, new RegExp(`^https://sonora-cloud\\.test\\.workers\\.dev/api/preview/${body.draftId}\\?exp=\\d+&sig=[0-9a-f]{64}$`));
    assert.ok(!/token|dropbox/i.test(urlButton.url), 'the URL carries only the signature, no credentials');
    // The signed URL in the message actually streams the stored draft.
    const streamed = await worker.fetch(new Request(urlButton.url), env);
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers.get('content-type'), 'audio/mpeg');
    assert.ok((await streamed.arrayBuffer()).byteLength > 0);
    // The callback buttons are unchanged.
    assert.deepEqual(
      buttons.filter((b) => b.callback_data).map((b) => b.callback_data).sort(),
      [
        `sonora:${body.draftId}:approve`,
        `sonora:${body.draftId}:discard`,
        `sonora:${body.draftId}:edit_lyrics`,
        `sonora:${body.draftId}:edit_meta`,
      ].sort()
    );
  } finally {
    stub.restore();
  }
});
