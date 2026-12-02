/**
 * Workers AI quota / capacity / rate-limit / timeout classification.
 * Every failure class falls back deterministically to the input
 * values, is recorded only as a `skipped` reason (no private content),
 * and never fails or retries the import. The free Neurons allocation
 * is finite; exhaustion is a normal fallback path, not an error.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3 } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { cleanMetadataWithAi } from '../src/services/metadata.js';
import { classifyAiError, AI_TIMEOUT_MS, AI_MAX_TOKENS } from '../src/services/ai.js';

const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';
const VALUES = { title: 'Original', artist: 'Artist' };
const ORIGIN = { title: 'tag', artist: 'tag' };

function throwingAiEnv(throwable, { count = null } = {}) {
  return fakeEnv({
    TELEGRAM_OWNER_IDS: `${OWNER}`,
    AI: {
      async run() {
        if (count) count.calls++;
        if (typeof throwable === 'function') return throwable();
        throw throwable;
      },
    },
  });
}

function quotaError() {
  const err = new Error('Daily quota exceeded: no Neurons remaining for today');
  err.status = 403;
  return err;
}

test('classifyAiError maps each error shape to its own skipped reason', () => {
  const timeoutErr = new Error('Workers AI request timed out');
  timeoutErr.code = 'AI_TIMEOUT';
  timeoutErr.name = 'AiTimeoutError';
  assert.equal(classifyAiError(timeoutErr), 'timeout');

  const rateLimit = new Error('Rate limit exceeded for this model');
  rateLimit.status = 429;
  assert.equal(classifyAiError(rateLimit), 'rate_limit');
  assert.equal(classifyAiError({ status: 429, message: 'slow down' }), 'rate_limit');
  assert.equal(classifyAiError(new Error('rate_limit: too many requests')), 'rate_limit');

  assert.equal(classifyAiError(quotaError()), 'quota_exhausted');
  assert.equal(classifyAiError(new Error('quota exhausted')), 'quota_exhausted');
  assert.equal(classifyAiError({ code: 'quota_exceeded', message: 'Neurons balance is 0' }), 'quota_exhausted');

  const capacity = new Error('Error 3040: Capacity temporarily exceeded. Please try again later.');
  capacity.code = 3040;
  assert.equal(classifyAiError(capacity), 'capacity_unavailable', '3040 capacity is distinct from quota');
  assert.equal(classifyAiError({ code: 3040, message: 'Capacity temporarily exceeded' }), 'capacity_unavailable');
  assert.equal(classifyAiError(new Error('model capacity temporarily exceeded')), 'capacity_unavailable');

  assert.equal(classifyAiError(new Error('AI unavailable')), 'provider_error');
  assert.equal(classifyAiError(new Error('boom')), 'provider_error');
  assert.equal(classifyAiError('plain string failure'), 'provider_error');
  assert.equal(classifyAiError(null), 'provider_error');
  assert.equal(classifyAiError(undefined), 'provider_error');
});

test('classification never leaks private content from the error into its result', () => {
  const secret = 'do-not-log-secret-token-xyz';
  const result = classifyAiError(new Error(`provider failed with token ${secret}`));
  assert.equal(result, 'provider_error');
  assert.ok(!result.includes(secret));
});

test('rate limit, quota, and capacity failures fall back deterministically with one call only', async () => {
  const cases = [
    [Object.assign(new Error('rate limit'), { status: 429 }), 'rate_limit'],
    [quotaError(), 'quota_exhausted'],
    [Object.assign(new Error('Error 3040: Capacity temporarily exceeded'), { code: 3040 }), 'capacity_unavailable'],
    [new Error('AI unavailable'), 'provider_error'],
  ];
  for (const [throwable, skipped] of cases) {
    const count = { calls: 0 };
    const result = await cleanMetadataWithAi(throwingAiEnv(throwable, { count }), VALUES, { origin: ORIGIN });
    assert.deepEqual(result.values, VALUES, `${skipped}: values preserved`);
    assert.deepEqual(result.origin, ORIGIN, `${skipped}: origins preserved`);
    assert.equal(result.skipped, skipped);
    assert.equal(count.calls, 1, `${skipped}: exactly one call, no retry loop`);
  }
});

test('a returned (non-thrown) provider error payload is classified the same way', async () => {
  const env = fakeEnv({
    AI: { async run() { return { error: { code: 3040, message: 'Capacity temporarily exceeded' } }; } },
  });
  const result = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN });
  assert.deepEqual(result.values, VALUES);
  assert.equal(result.skipped, 'capacity_unavailable');
  const stringError = fakeEnv({
    AI: { async run() { return { error: 'Daily quota exceeded' }; } },
  });
  assert.equal((await cleanMetadataWithAi(stringError, VALUES, {})).skipped, 'quota_exhausted');
});

test('timeout: a never-resolving call falls back fast with the injected budget', async () => {
  assert.equal(AI_TIMEOUT_MS, 20_000, 'production timeout budget stays 20s');
  // A promise that never settles: only the timeout timer can end the race.
  const never = new Promise(() => {});
  const env = throwingAiEnv(() => never);
  const started = Date.now();
  const result = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN }, { timeoutMs: 10 });
  const elapsed = Date.now() - started;
  assert.deepEqual(result.values, VALUES);
  assert.deepEqual(result.origin, ORIGIN);
  assert.equal(result.skipped, 'timeout');
  assert.ok(elapsed < 2000, `timeout path must be fast in tests (took ${elapsed}ms)`);
});

test('timeout: a call rejecting after the budget still reports timeout, not the late error', async () => {
  const env = throwingAiEnv(
    () => new Promise((_, reject) => setTimeout(() => reject(new Error('late provider boom')), 100))
  );
  const result = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN }, { timeoutMs: 10 });
  assert.equal(result.skipped, 'timeout');
  assert.deepEqual(result.values, VALUES);
});

test('repeated quota failures are deterministic: same input, same output, no throw', async () => {
  const env = throwingAiEnv(quotaError());
  const first = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN });
  const second = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN });
  const third = await cleanMetadataWithAi(env, VALUES, { origin: ORIGIN });
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
  assert.equal(first.skipped, 'quota_exhausted');
});

test('bounded output is requested on every call, including failing ones', async () => {
  const seen = [];
  const env = fakeEnv({
    AI: {
      async run(model, payload) {
        seen.push(payload);
        throw quotaError();
      },
    },
  });
  await cleanMetadataWithAi(env, VALUES, {});
  assert.equal(seen.length, 1);
  assert.equal(seen[0].max_tokens, AI_MAX_TOKENS);
});

test('quota failure during a draft import is recorded as quota_exhausted and the import continues', async () => {
  const env = throwingAiEnv(quotaError());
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
    assert.ok(body.jobId);
    await worker.queue(
      { messages: [{ body: { jobId: body.jobId, draftId: body.draftId }, ack() {}, retry() {} }] },
      env
    );
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'awaiting_review', 'quota exhaustion must never fail the import');
    const row = await env.DB.prepare("SELECT * FROM error_log WHERE code = 'ai_metadata_failed'").first();
    assert.ok(row, 'the quota failure is recorded');
    assert.equal(row.message, 'AI metadata cleanup skipped: quota_exhausted');
  } finally {
    stub.restore();
  }
});
