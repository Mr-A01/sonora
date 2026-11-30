import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importTrack } from '../src/jobs/import.js';
import { cleanupTrack, markDeleted } from '../src/jobs/cleanup.js';
import { fakeEnv, fakeAi, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';

let chatSeq = 2000;

async function seedTrack(env, { duration = 180 } = {}) {
  const id = crypto.randomUUID();
  const sourceId = crypto.randomUUID();
  const chatId = String(-(chatSeq++));
  await env.DB.prepare('INSERT INTO sources (id, chat_id, title) VALUES (?, ?, ?)').bind(sourceId, chatId, 'Chan').run();
  await env.DB.prepare(
    `INSERT INTO tracks (id, source_id, source_sequence, telegram_chat_id, telegram_message_id, status, source_metadata, duration_seconds)
     VALUES (?, ?, 1, ?, 1, 'pending', ?, ?)`
  )
    .bind(
      id,
      sourceId,
      chatId,
      JSON.stringify({ fileId: 'f1', filename: 'Aurora - Night Signal.mp3', durationSeconds: duration }),
      duration
    )
    .run();
  return id;
}

/** Runs one import against the Dropbox stub; returns the result and the fake store. */
async function runImport(env, trackId, bytes, ext, stubOpts = {}) {
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store, ...stubOpts });
  try {
    const result = await importTrack(env, trackId, { ext });
    return { result, store, stub };
  } finally {
    stub.restore();
  }
}

test('full import publishes a ready track with Dropbox audio and cover', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora', cover: makeJpeg() } });
  const { result, store } = await runImport(env, trackId, bytes, 'mp3');
  assert.equal(result.status, 'ready');
  const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(row.title, 'Night Signal');
  assert.equal(row.artist, 'Aurora');
  assert.equal(row.year, null, 'year must stay null rather than being invented');
  assert.equal(row.dropbox_path, `/SONORA/audio/${trackId}/original.mp3`);
  assert.equal(row.dropbox_cover_path, `/SONORA/covers/${trackId}/cover.jpg`);
  assert.ok(store.has(row.dropbox_path), 'audio must be in Dropbox');
  assert.ok(store.has(row.dropbox_cover_path), 'cover must be in Dropbox');
  const storage = await env.DB.prepare('SELECT * FROM track_storage WHERE track_id = ? ORDER BY object_type').bind(trackId).all();
  assert.deepEqual(
    storage.results.map((r) => [r.provider, r.object_type, r.state]),
    [
      ['dropbox', 'audio', 'stored'],
      ['dropbox', 'cover', 'stored'],
    ]
  );
  const manifest = await env.DB.prepare(`SELECT id FROM tracks WHERE status='ready'`).all();
  assert.equal(manifest.results.length, 1);
});

test('a download failure leaves the track unpublished and retryable', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }), telegramFailDownload: true });
  try {
    await assert.rejects(() => importTrack(env, trackId, { ext: 'mp3' }));
    const row = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first();
    assert.equal(row.status, 'pending');
    const errors = await env.DB.prepare('SELECT COUNT(*) AS n FROM error_log').first();
    assert.ok(errors.n >= 1);
  } finally {
    stub.restore();
  }
});

test('a Dropbox upload failure fails closed: never published with a missing file', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  await assert.rejects(() =>
    runImport(env, trackId, makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }), 'mp3', { failDropboxUpload: true })
  );
  const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(row.status, 'failed', 'a failed upload must not leave the track publishable');
  assert.match(row.error, /Dropbox upload failed/);
  const storage = await env.DB.prepare('SELECT state FROM track_storage WHERE track_id = ?').bind(trackId).first();
  assert.equal(storage.state, 'failed');
});

test('no configured Dropbox account fails closed instead of publishing', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }) });
  try {
    await assert.rejects(() => importTrack(env, trackId, { ext: 'mp3' }));
    const row = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first();
    assert.equal(row.status, 'failed');
  } finally {
    stub.restore();
  }
});

test('unknown duration is never published as zero', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env, { duration: null });
  const { result } = await runImport(env, trackId, new Uint8Array(1000).fill(1), 'bin');
  assert.equal(result.status, 'needs_review');
  const row = await env.DB.prepare('SELECT duration_seconds, error, dropbox_path FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(row.duration_seconds, null);
  assert.match(row.error, /duration_unknown/);
  assert.ok(row.dropbox_path, 'the file is stored even when metadata is incomplete');
});

test('embedded synchronized lyrics skip transcription', async () => {
  let transcribed = false;
  const env = fakeEnv({
    AI: {
      async run(model, payload) {
        if (String(model).includes('whisper')) {
          transcribed = true;
          return { text: 'should not run', segments: [] };
        }
        return { choices: [{ message: { content: '{}' } }] };
      },
    },
  });
  const trackId = await seedTrack(env);
  const bytes = makeMp3({
    seconds: 200,
    id3: { title: 'T', artist: 'A', synced: true, syncedMs: [[0, 'یک'], [5000, 'دو']] },
  });
  const { result } = await runImport(env, trackId, bytes, 'mp3');
  assert.equal(result.status, 'ready');
  assert.equal(transcribed, false, 'Whisper must not run when SYLT exists');
  const lyrics = await env.DB.prepare('SELECT source, format, segments FROM lyrics WHERE track_id = ?').bind(trackId).first();
  assert.equal(lyrics.source, 'embedded');
  assert.equal(lyrics.format, 'line');
  const segments = JSON.parse(lyrics.segments);
  assert.equal(segments[1].start, 5);
});

test('plain embedded lyrics are stored as plain, never as synchronized', async () => {
  const env = fakeEnv({ AI: { async run() { throw new Error('must not be called'); } } });
  const trackId = await seedTrack(env);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', plain: 'یک\nدو' } });
  await runImport(env, trackId, bytes, 'mp3');
  const lyrics = await env.DB.prepare('SELECT source, format, segments FROM lyrics WHERE track_id = ?').bind(trackId).first();
  assert.equal(lyrics.format, 'plain');
  assert.equal(lyrics.segments, null);
});

test('missing lyrics trigger the transcription path', async () => {
  const env = fakeEnv({ AI: fakeAi() });
  const trackId = await seedTrack(env);
  await runImport(env, trackId, makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }), 'mp3');
  const lyrics = await env.DB.prepare('SELECT source, model FROM lyrics WHERE track_id = ?').bind(trackId).first();
  assert.equal(lyrics.source, 'generated');
  assert.match(lyrics.model, /cloudflare/);
});

test('deletion removes the manifest entry, then cleans Dropbox storage', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  const { store } = await runImport(env, trackId, bytes, 'mp3');
  const before = await env.DB.prepare('SELECT dropbox_path, dropbox_cover_path FROM tracks WHERE id = ?').bind(trackId).first();
  assert.ok(store.has(before.dropbox_path));

  await markDeleted(env, trackId);
  const deleting = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(deleting.status, 'deleting');

  // The stub must stay active while cleanup talks to Dropbox.
  const stub = stubExternal({ dropboxStore: store });
  try {
    const result = await cleanupTrack(env, trackId);
    assert.equal(result.ok, true);
  } finally {
    stub.restore();
  }
  assert.equal(store.has(before.dropbox_path), false);
  assert.equal(store.has(before.dropbox_cover_path), false);
  const after = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first();
  assert.equal(after.status, 'deleted');
});

test("deleting one track keeps another track's own cover", async () => {
  const env = fakeEnv();
  const a = await seedTrack(env);
  const b = await seedTrack(env);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  await runImport(env, a, bytes, 'mp3');
  const second = await runImport(env, b, bytes, 'mp3');
  const store = second.store;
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
