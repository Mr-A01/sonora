/**
 * Workers AI metadata cleanup only: normalize all fields, preserve
 * Persian, never invent a year, reject invalid output, and fall back
 * without failing the import. Provenance is 'ai' only when the AI
 * actually changed or suggested a value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3 } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { cleanMetadataWithAi, validateAiMetadata } from '../src/services/metadata.js';

const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';

function aiEnv(cleaned, { fail = false } = {}) {
  return fakeEnv({
    TELEGRAM_OWNER_IDS: `${OWNER}`,
    AI: {
      async run() {
        if (fail) throw new Error('AI unavailable');
        return { choices: [{ message: { content: cleaned } }] };
      },
    },
  });
}

test('cleanup normalizes every field and marks only changed fields as ai', async () => {
  const env = aiEnv('{"title":"  Night   Signal ","artist":"Aurora","album":"Northern Lights (Deluxe)","genre":"  Pop  ","language":"fa"}');
  const result = await cleanMetadataWithAi(
    env,
    { title: 'night signal', artist: 'Aurora', album: 'Northern Lights', genre: 'pop' },
    { origin: { title: 'tag', artist: 'tag', album: 'filename', genre: 'tag' } }
  );
  assert.equal(result.values.title, 'Night Signal');
  assert.equal(result.origin.title, 'ai');
  assert.equal(result.origin.artist, 'tag', 'an unchanged field keeps its input origin');
  assert.equal(result.origin.album, 'ai');
  assert.equal(result.origin.genre, 'ai');
  assert.equal(result.skipped, undefined);
});

test('cleanup preserves Persian text and suggests a missing field conservatively', async () => {
  const env = aiEnv('{"title":"آواز","artist":"خواننده","genre":"پاپ"}');
  const result = await cleanMetadataWithAi(
    env,
    { title: 'آواز', artist: 'خواننده' },
    { origin: { title: 'tag', artist: 'tag' }, filename: 'song.mp3' }
  );
  assert.equal(result.values.title, 'آواز');
  assert.equal(result.origin.title, 'tag', 'identical Persian values are not marked ai');
  assert.equal(result.values.genre, 'پاپ');
  assert.equal(result.origin.genre, 'ai', 'a suggested missing field is ai');
});

test('cleanup never invents a year; an evidenced year is accepted', async () => {
  const invented = await cleanMetadataWithAi(aiEnv('{"year":1999}'), {}, { filename: 'song.mp3' });
  assert.equal(invented.values.year, undefined, 'a year with no evidence in context must be dropped');
  const evidenced = await cleanMetadataWithAi(aiEnv('{"year":1999}'), {}, { filename: 'Best of 1999.mp3' });
  assert.equal(evidenced.values.year, 1999);
  assert.equal(evidenced.origin.year, 'ai');
  const kept = await cleanMetadataWithAi(aiEnv('{"year":2001}'), { year: 2001 }, { origin: { year: 'tag' }, filename: 'x.mp3' });
  assert.equal(kept.values.year, 2001);
  assert.equal(kept.origin.year, 'tag', 'an unchanged year keeps its origin');
});

test('invalid JSON and AI failure fall back to the original values', async () => {
  const values = { title: 'Original', artist: 'Artist' };
  const invalid = await cleanMetadataWithAi(aiEnv('not json at all'), values, { origin: { title: 'tag' } });
  assert.deepEqual(invalid.values, values);
  assert.equal(invalid.skipped, 'invalid_output');
  const failed = await cleanMetadataWithAi(aiEnv('', { fail: true }), values, { origin: { title: 'tag' } });
  assert.deepEqual(failed.values, values);
  assert.equal(failed.skipped, 'provider_error');
  const noAi = await cleanMetadataWithAi(fakeEnv({ AI: null }), values, {});
  assert.deepEqual(noAi.values, values);
  assert.equal(noAi.skipped, 'ai_unavailable');
});

test('validateAiMetadata enforces length caps, year range, and control characters', () => {
  const out = validateAiMetadata(
    JSON.stringify({
      title: 'x'.repeat(201),
      artist: 'OK',
      genre: 'g'.repeat(81),
      language: 'l'.repeat(81),
      year: 1800,
    }),
    { allowedFields: ['title', 'artist', 'album', 'year', 'genre', 'language'] }
  );
  assert.deepEqual(out, { artist: 'OK' }, 'overlong/out-of-range fields are dropped, not truncated');
  const control = validateAiMetadata('{"title":"a\\u0007b"}', { allowedFields: ['title'] });
  assert.deepEqual(control, {});
  const future = validateAiMetadata(JSON.stringify({ year: new Date().getUTCFullYear() + 5 }), { allowedFields: ['year'] });
  assert.deepEqual(future, {});
  const fenced = validateAiMetadata('```json\n{"title":"Fenced"}\n```', { allowedFields: ['title'] });
  assert.equal(fenced.title, 'Fenced');
});

test('draft preview shows ai-suggested provenance only when the AI changed a value', async () => {
  const env = aiEnv('{"title":"Cleaned Title","artist":"Aurora"}');
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora' } });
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
          file_id: 'file-10',
          file_unique_id: 'uniq-10',
          duration: 200,
          file_size: bytes.length,
          mime_type: 'audio/mpeg',
          file_name: 'Aurora - Night Signal.mp3',
          title: 'Night Signal',
          performer: 'Aurora',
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
    assert.ok(body.jobId);
    await worker.queue(
      { messages: [{ body: { jobId: body.jobId, draftId: body.draftId }, ack() {}, retry() {} }] },
      env
    );
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'awaiting_review');
    const previews = stub.requests
      .filter((r) => r.url.includes('/sendMessage'))
      .map((r) => r.body?.text || '')
      .filter((t) => t.includes('Draft preview'));
    assert.equal(previews.length, 1);
    assert.match(previews[0], /Title: Cleaned Title \(ai-suggested\)/);
    assert.match(previews[0], /Artist: Aurora \(extracted\)/, 'an unchanged value keeps extracted provenance');
    // The failure of the AI path must be recorded, not fatal: here the
    // AI succeeded, so no ai_metadata_failed row exists.
    const errors = await env.DB.prepare("SELECT COUNT(*) AS n FROM error_log WHERE code = 'ai_metadata_failed'").first();
    assert.equal(errors.n, 0);
  } finally {
    stub.restore();
  }
});

test('AI failure during a draft import is recorded and the import continues', async () => {
  const env = aiEnv('', { fail: true });
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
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
          file_id: 'file-10',
          file_unique_id: 'uniq-10',
          duration: 200,
          file_size: bytes.length,
          mime_type: 'audio/mpeg',
          file_name: 'T - A.mp3',
          title: 'T',
          performer: 'A',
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
    await worker.queue(
      { messages: [{ body: { jobId: body.jobId, draftId: body.draftId }, ack() {}, retry() {} }] },
      env
    );
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'awaiting_review', 'AI failure must never fail the import');
    const row = await env.DB.prepare("SELECT * FROM error_log WHERE code = 'ai_metadata_failed'").first();
    assert.ok(row, 'the AI failure is recorded with its code');
  } finally {
    stub.restore();
  }
});
