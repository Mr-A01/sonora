import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectAudioExtension,
  audioContentType,
  AUDIO_CONTENT_TYPES,
} from '../src/services/audio.js';
import { analyzeAudio, uploadAudioAndCover, processDraft } from '../src/jobs/draftImport.js';
import { createDraft } from '../src/db/drafts.js';
import { fakeEnv, fakeAi, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3 } from './fixtures.js';

// --- format detection -------------------------------------------------------

test('declared MIME types map to the right container and content type', () => {
  const cases = [
    ['audio/mpeg', 'song.mp3', 'mp3', 'audio/mpeg'],
    ['audio/mp4', 'song.m4a', 'm4a', 'audio/mp4'],
    ['audio/x-m4a', 'song.m4a', 'm4a', 'audio/mp4'],
    ['audio/aac', 'song.aac', 'm4a', 'audio/mp4'],
    ['audio/ogg', 'song.ogg', 'ogg', 'audio/ogg'],
    ['audio/vorbis', 'song.oga', 'ogg', 'audio/ogg'],
    ['audio/opus', 'song.opus', 'opus', 'audio/ogg'],
    ['audio/flac', 'song.flac', 'flac', 'audio/flac'],
    ['audio/x-flac', 'song.flac', 'flac', 'audio/flac'],
    ['audio/wav', 'song.wav', 'wav', 'audio/wav'],
    ['audio/x-wav', 'song.wav', 'wav', 'audio/wav'],
  ];
  for (const [mime, filename, ext, contentType] of cases) {
    assert.equal(detectAudioExtension(mime, filename), ext, `${mime} should be ${ext}`);
    assert.equal(audioContentType(ext), contentType, `${ext} should be ${contentType}`);
  }
});

test('MIME type wins over a misleading filename', () => {
  assert.equal(detectAudioExtension('audio/mp4', 'track.mp3'), 'm4a', 'M4A bytes must not be labelled MP3');
  assert.equal(detectAudioExtension('audio/flac', 'track.mp3'), 'flac');
  assert.equal(detectAudioExtension('audio/mpeg', 'track.m4a'), 'mp3');
});

test('unknown formats resolve to bin and a non-audio content type', () => {
  assert.equal(detectAudioExtension('application/octet-stream', 'blob.dat'), 'bin');
  assert.equal(detectAudioExtension('', ''), 'bin');
  assert.equal(audioContentType('bin'), 'application/octet-stream');
  assert.equal(audioContentType('something-else'), 'application/octet-stream');
});

test('filename fallback is used only when no MIME type identifies the format', () => {
  assert.equal(detectAudioExtension('application/octet-stream', 'song.m4a'), 'm4a');
  assert.equal(detectAudioExtension('', 'song.flac'), 'flac');
  assert.equal(detectAudioExtension('application/octet-stream', 'song.OPUS'), 'opus');
});

test('every declared content type is a real media or binary type', () => {
  for (const [ext, type] of Object.entries(AUDIO_CONTENT_TYPES)) {
    assert.match(type, /^audio\/[a-z0-9.+-]+$|^application\/octet-stream$/, `${ext} -> ${type}`);
  }
  assert.equal(AUDIO_CONTENT_TYPES.m4a, 'audio/mp4', 'm4a must never be audio/ogg');
});

// --- stored Dropbox metadata (draft pipeline units) -------------------------

async function uploadWithDropbox(env, trackId, bytes, ext, cover = null) {
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ dropboxStore: store });
  try {
    const uploaded = await uploadAudioAndCover(env, env.DB, { trackId, bytes, ext, cover });
    return { uploaded, store };
  } finally {
    stub.restore();
  }
}

async function storedAudioRow(env, trackId) {
  return env.DB.prepare(
    `SELECT s.object_key AS dropbox_path, s.content_type, s.state FROM tracks t
     JOIN track_storage s ON s.track_id = t.id AND s.object_type = 'audio'
     WHERE t.id = ?`
  ).bind(trackId).first();
}

async function seedTrack(env) {
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, status) VALUES (?, 'pending')`).bind(id).run();
  return id;
}

test('m4a upload stores audio/mp4 with a Dropbox path', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  const bytes = new Uint8Array(512).fill(7);
  const { duration } = analyzeAudio(bytes, 'm4a', { filename: 'x.m4a' });
  assert.equal(duration, null, 'duration is unknown for unparseable M4A bytes');
  const { uploaded, store } = await uploadWithDropbox(env, trackId, bytes, 'm4a');
  assert.match(uploaded.audioPath, /\.m4a$/);
  assert.match(uploaded.audioPath, /^\/SONORA\/audio\//);
  const row = await storedAudioRow(env, trackId);
  assert.equal(row.content_type, 'audio/mp4');
  assert.equal(row.state, 'stored');
  assert.ok(store.has(row.dropbox_path));
});

test('unidentified audio is stored as opaque bytes, never as MP3', async () => {
  const env = fakeEnv();
  const trackId = await seedTrack(env);
  const ext = detectAudioExtension('application/octet-stream', 'blob.dat');
  assert.equal(ext, 'bin');
  const { uploaded, store } = await uploadWithDropbox(env, trackId, new Uint8Array(400).fill(3), ext);
  assert.ok(!/\.mp3$/.test(uploaded.audioPath), `unexpected MP3 path: ${uploaded.audioPath}`);
  const row = await storedAudioRow(env, trackId);
  assert.equal(row.content_type, 'application/octet-stream');
  assert.ok(store.has(row.dropbox_path));
});

test('an unsupported ext argument degrades to bin instead of guessing', async () => {
  const env = fakeEnv({ AI: { async run() { throw new Error('AI must not run'); } } });
  const trackId = await seedTrack(env);
  const ext = detectAudioExtension('', 'x.exe');
  assert.equal(ext, 'bin', 'unknown extension must degrade to bin');
  const { uploaded } = await uploadWithDropbox(env, trackId, new Uint8Array(400).fill(3), ext);
  assert.ok(!/\.exe$/.test(uploaded.audioPath), 'unknown extension must not reach the object path');
  const row = await storedAudioRow(env, trackId);
  assert.equal(row.content_type, 'application/octet-stream');
});

test('mp3 and flac uploads keep their media types', async () => {
  for (const [ext, expected, bytes] of [
    ['mp3', 'audio/mpeg', makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } })],
    ['flac', 'audio/flac', new Uint8Array(64).fill(0)],
  ]) {
    const env = fakeEnv();
    const trackId = await seedTrack(env);
    await uploadWithDropbox(env, trackId, bytes, ext);
    const row = await storedAudioRow(env, trackId);
    assert.equal(row.content_type, expected);
  }
});

// --- no transcription, no lyrics --------------------------------------------

test('the draft pipeline never calls a transcription model and creates no lyrics row', async () => {
  let aiCalls = 0;
  const models = [];
  const env = fakeEnv({
    AI: {
      async run(model, payload) {
        aiCalls++;
        models.push(model);
        return fakeAi().run(model, payload);
      },
    },
  });
  const draftId = crypto.randomUUID();
  await createDraft(env.DB, {
    id: draftId,
    ownerId: 777001,
    fileId: 'file-1',
    chatId: 777001,
    messageId: 55,
    idempotencyKey: `telegram:${draftId}`,
    ownerSequence: 1,
  });
  await env.DB.prepare(`INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status) VALUES (?, ?, ?, 'pending')`)
    .bind(draftId, '777001', 55)
    .run();
  await env.DB.prepare('UPDATE drafts SET metadata_json = ? WHERE id = ?')
    .bind(JSON.stringify({ fields: {}, duration_seconds: 200, filename: 'T - A.mp3', mime_type: 'audio/mpeg', ext: 'mp3', telegram_title: 'T', telegram_performer: 'A' }), draftId)
    .run();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: new Map() });
  try {
    const result = await processDraft(env, draftId, { ext: 'mp3' });
    assert.equal(result.status, 'awaiting_review');
  } finally {
    stub.restore();
  }
  assert.ok(models.every((m) => !String(m).includes('whisper')), 'no Whisper model may be called');
  const lyrics = await env.DB.prepare('SELECT COUNT(*) AS n FROM lyrics WHERE track_id = ?').bind(draftId).first();
  assert.equal(lyrics.n, 0);
  assert.ok(aiCalls >= 0, 'metadata cleanup may run; transcription must not');
});
