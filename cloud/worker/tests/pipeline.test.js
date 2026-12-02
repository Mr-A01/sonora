import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processDraft, publishDraft } from '../src/jobs/draftImport.js';
import { createDraft } from '../src/db/drafts.js';
import { cleanupTrack, markDeleted } from '../src/jobs/cleanup.js';
import { fakeEnv, fakeAi, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';

const OWNER = 777001;

/** Seeds a Telegram DM draft (draft + pending track row) ready to process. */
let messageSeq = 100;
async function seedDraft(env, { bytes, filename = 'Aurora - Night Signal.mp3', duration = 200 } = {}) {
  const draftId = crypto.randomUUID();
  const messageId = messageSeq++;
  await createDraft(env.DB, {
    id: draftId,
    ownerId: OWNER,
    fileId: 'file-1',
    chatId: OWNER,
    messageId,
    idempotencyKey: `telegram:${draftId}`,
    ownerSequence: messageId,
  });
  await env.DB.prepare(
    `INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status, source_metadata)
     VALUES (?, ?, ?, 'pending', ?)`
  )
    .bind(draftId, String(OWNER), messageId, JSON.stringify({ draft: true, fileId: 'file-1' }))
    .run();
  await env.DB.prepare('UPDATE drafts SET metadata_json = ? WHERE id = ?')
    .bind(
      JSON.stringify({
        fields: {},
        duration_seconds: duration,
        file_size_bytes: bytes?.length ?? null,
        filename,
        mime_type: 'audio/mpeg',
        ext: 'mp3',
        cover_present: false,
        cover_mime: null,
        telegram_title: 'Night Signal',
        telegram_performer: 'Aurora',
      }),
      draftId
    )
    .run();
  return draftId;
}

async function runDraft(env, draftId, bytes, stubOpts = {}) {
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store, ...stubOpts });
  try {
    const result = await processDraft(env, draftId, { ext: 'mp3' });
    return { result, store, stub };
  } finally {
    stub.restore();
  }
}

test('full draft import reaches awaiting_review with Dropbox audio and cover', async () => {
  const env = fakeEnv();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora', cover: makeJpeg() } });
  const draftId = await seedDraft(env, { bytes });
  const { result, store } = await runDraft(env, draftId, bytes);
  assert.equal(result.status, 'awaiting_review');
  const draft = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?').bind(draftId).first();
  assert.equal(draft.status, 'awaiting_review');
  assert.ok(store.has(`/SONORA/audio/${draftId}/original.mp3`));
  assert.ok(store.has(`/SONORA/covers/${draftId}/cover.jpg`));
  const storage = await env.DB.prepare('SELECT * FROM track_storage WHERE track_id = ? ORDER BY object_type').bind(draftId).all();
  assert.deepEqual(
    storage.results.map((r) => [r.provider, r.object_type, r.state]),
    [
      ['dropbox', 'audio', 'stored'],
      ['dropbox', 'cover', 'stored'],
    ]
  );
  // Approval publishes a ready track with the tag metadata, no invented year.
  const published = await publishDraft(env, draftId);
  assert.equal(published.ok, true);
  const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(draftId).first();
  assert.equal(row.status, 'ready');
  assert.equal(row.title, 'Night Signal');
  assert.equal(row.artist, 'Aurora');
  assert.equal(row.year, null, 'year must stay null rather than being invented');
  const manifest = await env.DB.prepare(`SELECT id FROM tracks WHERE status='ready'`).all();
  assert.equal(manifest.results.length, 1);
});

test('a download failure leaves the draft failed and retryable, and records an error', async () => {
  const env = fakeEnv();
  const draftId = await seedDraft(env, { bytes: makeMp3({ seconds: 200 }) });
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }), telegramFailDownload: true });
  try {
    await assert.rejects(() => processDraft(env, draftId, { ext: 'mp3' }));
    const draft = await env.DB.prepare('SELECT status, attempts FROM drafts WHERE id = ?').bind(draftId).first();
    assert.equal(draft.status, 'failed');
    assert.equal(draft.attempts, 1);
    const errors = await env.DB.prepare('SELECT COUNT(*) AS n FROM error_log').first();
    assert.ok(errors.n >= 1);
    const coded = await env.DB.prepare("SELECT code FROM error_log WHERE code = 'telegram_download_failed'").first();
    assert.ok(coded, 'the download failure is recorded with its error code');
  } finally {
    stub.restore();
  }
});

test('a Dropbox upload failure fails closed: never published with a missing file', async () => {
  const env = fakeEnv();
  const draftId = await seedDraft(env, { bytes: makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }) });
  await assert.rejects(() =>
    runDraft(env, draftId, makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }), { failDropboxUpload: true })
  );
  const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(draftId).first();
  assert.equal(row.status, 'failed', 'a failed upload must not leave the track publishable');
  assert.match(row.error, /Dropbox upload failed/);
  const storage = await env.DB.prepare('SELECT state FROM track_storage WHERE track_id = ?').bind(draftId).first();
  assert.equal(storage.state, 'failed');
});

test('no configured Dropbox account fails closed instead of publishing', async () => {
  const env = fakeEnv();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
  const draftId = await seedDraft(env, { bytes });
  const stub = stubExternal({ telegramBytes: bytes });
  try {
    await assert.rejects(() => processDraft(env, draftId, { ext: 'mp3' }));
    const row = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(draftId).first();
    assert.equal(row.status, 'failed');
  } finally {
    stub.restore();
  }
});

test('unknown duration waits for review and blocks publishing, never zero', async () => {
  const env = fakeEnv();
  const bytes = new Uint8Array(1000).fill(1);
  const draftId = await seedDraft(env, { bytes, duration: null, filename: 'lonely-track.bin' });
  const { result, store } = await runDraft(env, draftId, bytes);
  assert.equal(result.status, 'awaiting_review');
  const draft = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?').bind(draftId).first();
  const meta = JSON.parse(draft.metadata_json);
  assert.equal(meta.duration_seconds, null);
  assert.ok(store.has(`/SONORA/audio/${draftId}/original.mp3`), 'the file is stored even when duration is unknown');
  const published = await publishDraft(env, draftId);
  assert.equal(published.ok, false);
  assert.equal(published.error, 'missing_fields');
  assert.deepEqual(published.missing, ['duration'], 'filename and Telegram metadata supply title/artist; only duration stays missing');
});

test('no lyrics are created by the draft pipeline', async () => {
  const env = fakeEnv();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', plain: 'یک\nدو' } });
  const draftId = await seedDraft(env, { bytes });
  await runDraft(env, draftId, bytes);
  const lyrics = await env.DB.prepare('SELECT COUNT(*) AS n FROM lyrics WHERE track_id = ?').bind(draftId).first();
  assert.equal(lyrics.n, 0, 'embedded lyrics text must not be stored');
});

test('deletion removes the manifest entry, then cleans Dropbox storage', async () => {
  const env = fakeEnv();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  const draftId = await seedDraft(env, { bytes });
  const { store } = await runDraft(env, draftId, bytes);
  await publishDraft(env, draftId);
  const before = await env.DB.prepare('SELECT dropbox_path, dropbox_cover_path FROM tracks WHERE id = ?').bind(draftId).first();
  assert.ok(store.has(before.dropbox_path));

  await markDeleted(env, draftId);
  const deleting = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(draftId).first();
  assert.equal(deleting.status, 'deleting');

  // The stub must stay active while cleanup talks to Dropbox.
  const stub = stubExternal({ dropboxStore: store });
  try {
    const result = await cleanupTrack(env, draftId);
    assert.equal(result.ok, true);
  } finally {
    stub.restore();
  }
  assert.equal(store.has(before.dropbox_path), false);
  assert.equal(store.has(before.dropbox_cover_path), false);
  const after = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(draftId).first();
  assert.equal(after.status, 'deleted');
});

test("deleting one track keeps another track's own cover", async () => {
  const env = fakeEnv();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  const a = await seedDraft(env, { bytes });
  const first = await runDraft(env, a, bytes);
  const store = first.store;
  const b = await seedDraft(env, { bytes });
  // Second import shares the same Dropbox stub store as the first.
  await seedDropboxAccount(env.DB);
  const stub2 = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    await processDraft(env, b, { ext: 'mp3' });
  } finally {
    stub2.restore();
  }
  const coverA = await env.DB.prepare('SELECT dropbox_cover_path FROM tracks WHERE id = ?').bind(a).first();
  const coverB = await env.DB.prepare('SELECT dropbox_cover_path FROM tracks WHERE id = ?').bind(b).first();
  assert.notEqual(coverA.dropbox_cover_path, coverB.dropbox_cover_path, 'covers are per-track paths');

  await markDeleted(env, a);
  const stub = stubExternal({ dropboxStore: store });
  try {
    assert.equal((await cleanupTrack(env, a)).ok, true);
  } finally {
    stub.restore();
  }
  assert.equal(store.has(coverA.dropbox_cover_path), false);
  assert.equal(store.has(coverB.dropbox_cover_path), true, "the other track's cover survives");
});

test('failed cleanup stays visible and retryable', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const id = crypto.randomUUID();
  const audioPath = `/SONORA/audio/${id}/original.mp3`;
  const store = new Map([[audioPath, { bytes: new Uint8Array([1]) }]]);
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, status, dropbox_account_id, dropbox_path) VALUES (?, 'X', 'ready', ?, ?)`
  ).bind(id, accountId, audioPath).run();
  await env.DB.prepare(
    `INSERT INTO track_storage (track_id, provider, object_key, object_type, dropbox_account_id, state, idempotency_key) VALUES (?, 'dropbox', ?, 'audio', ?, 'stored', ?)`
  ).bind(id, audioPath, accountId, `${id}:dropbox:${audioPath}`).run();
  await markDeleted(env, id);
  const stub = stubExternal({ dropboxStore: store, failDropboxDelete: true });
  try {
    const result = await cleanupTrack(env, id);
    assert.equal(result.ok, false);
  } finally {
    stub.restore();
  }
  const row = await env.DB.prepare('SELECT status, error FROM tracks WHERE id = ?').bind(id).first();
  assert.equal(row.status, 'deleting');
  assert.match(row.error, /cleanup_failed/);
});

test('two accounts: fallback selection skips a full account', async () => {
  const { pickAccount } = await import('../src/services/dropbox.js');
  const env = fakeEnv();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO dropbox_accounts (id, label, refresh_token_enc, refresh_token_iv, enabled, health, quota_used, quota_total)
     VALUES ('a','full','x','y',1,'healthy',100,105)`
  ).run();
  await env.DB.prepare(
    `INSERT INTO dropbox_accounts (id, label, refresh_token_enc, refresh_token_iv, enabled, health, quota_used, quota_total, created_at)
     VALUES ('b','roomy','x','y',1,'healthy',10,900000000000,?)`
  ).bind(now).run();
  const chosen = await pickAccount(env.DB, env, 1024 * 1024);
  assert.equal(chosen.id, 'b');
});
