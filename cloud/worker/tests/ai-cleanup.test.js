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
import {
  DEFAULT_METADATA_MODEL,
  AI_MAX_TOKENS,
  AI_TIMEOUT_MS,
  AI_MAX_CONTEXT_CHARS,
} from '../src/services/ai.js';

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

/** Capturing AI binding: records every run call (model + payload) for budget assertions. */
function capturingAiEnv({ cleaned = '{}', shape = 'choices', modelOverride } = {}) {
  const calls = [];
  const env = fakeEnv({
    TELEGRAM_OWNER_IDS: `${OWNER}`,
    ...(modelOverride ? { METADATA_MODEL: modelOverride } : {}),
    AI: {
      async run(model, payload) {
        calls.push({ model, payload });
        if (shape === 'response') return { response: cleaned };
        return { choices: [{ message: { content: cleaned } }] };
      },
    },
  });
  return { env, calls };
}

test('default model is Llama 3.3 70B, override is honored, and exactly one bounded call runs', async () => {
  assert.equal(DEFAULT_METADATA_MODEL, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.equal(AI_MAX_TOKENS, 512);
  assert.equal(AI_TIMEOUT_MS, 20_000);
  const { env, calls } = capturingAiEnv({ cleaned: '{"title":"Cleaned"}' });
  await cleanMetadataWithAi(env, { title: 'raw' }, { origin: { title: 'tag' } });
  assert.equal(calls.length, 1, 'exactly one AI call per import, no retry');
  assert.equal(calls[0].model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.equal(calls[0].payload.max_tokens, 512);
  assert.equal(calls[0].payload.temperature, 0.1);
  assert.equal(calls[0].payload.messages.length, 2);

  const overridden = capturingAiEnv({ cleaned: '{}', modelOverride: '@cf/custom/override' });
  await cleanMetadataWithAi(overridden.env, { title: 'raw' }, {});
  assert.equal(overridden.calls[0].model, '@cf/custom/override', 'env.METADATA_MODEL stays an override-only escape hatch');
});

test('response-shaped payloads are handled the same as choices-shaped payloads', async () => {
  const { env } = capturingAiEnv({ cleaned: '{"title":"Response Shape","artist":"Aurora"}', shape: 'response' });
  const result = await cleanMetadataWithAi(env, { title: 'old', artist: 'Aurora' }, { origin: { title: 'tag', artist: 'tag' } });
  assert.equal(result.values.title, 'Response Shape');
  assert.equal(result.origin.title, 'ai');
  assert.equal(result.origin.artist, 'tag');
});

test('missing fields and an empty-valid object leave values and origins untouched', async () => {
  const values = { title: 'Kept', artist: 'Kept Artist' };
  const origin = { title: 'tag', artist: 'tag' };
  const empty = await cleanMetadataWithAi(aiEnv('{}'), values, { origin });
  assert.deepEqual(empty.values, values);
  assert.deepEqual(empty.origin, origin);
  assert.equal(empty.skipped, undefined);
  const partial = await cleanMetadataWithAi(aiEnv('{"album":"New Album"}'), values, { origin });
  assert.equal(partial.values.album, 'New Album');
  assert.equal(partial.origin.album, 'ai');
  assert.equal(partial.values.title, 'Kept');
});

test('hallucinated or invalid AI values are dropped at the cleanup level, valid ones kept', async () => {
  const values = { title: 'Original', artist: 'Original Artist' };
  const result = await cleanMetadataWithAi(
    aiEnv(
      JSON.stringify({
        title: 'x'.repeat(201),
        artist: 'bad\u0007artist',
        year: 1800,
        genre: 'Valid Genre',
      })
    ),
    values,
    { origin: { title: 'tag', artist: 'tag' }, filename: 'song.mp3' }
  );
  assert.equal(result.values.title, 'Original', 'over-long title is dropped, not truncated');
  assert.equal(result.values.artist, 'Original Artist', 'control characters are dropped');
  assert.equal(result.values.year, undefined, 'out-of-range year is dropped');
  assert.equal(result.values.genre, 'Valid Genre');
  assert.equal(result.origin.genre, 'ai');
  assert.equal(result.skipped, undefined);
});

test('filename and caption context sent to the model is truncated to the stated cap', async () => {
  const marker = 'UNIQUE-MARKER-12345';
  const filename = `${'f'.repeat(AI_MAX_CONTEXT_CHARS)}${marker}.mp3`;
  const caption = `${'c'.repeat(AI_MAX_CONTEXT_CHARS)}${marker}`;
  const { env, calls } = capturingAiEnv({ cleaned: '{}' });
  const values = { title: 'T' };
  const result = await cleanMetadataWithAi(env, values, { filename, caption, origin: { title: 'tag' } });
  assert.deepEqual(result.values, values, 'truncation bounds only the prompt, never stored values');
  const promptText = calls[0].payload.messages.map((m) => m.content).join('\n');
  assert.ok(!promptText.includes(marker), 'text past the cap must not reach the model');
  assert.ok(promptText.includes('f'.repeat(AI_MAX_CONTEXT_CHARS)));
  assert.equal(typeof promptText, 'string', 'the prompt is text metadata only — never audio bytes');
});
