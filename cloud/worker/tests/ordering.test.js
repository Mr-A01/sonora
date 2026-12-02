/**
 * Sequential per-owner processing: durable owner sequences, the
 * earlier-unfinished gate, lease recovery, and dead-letter behavior.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3 } from './fixtures.js';
import { createDraft, getDraft } from '../src/db/drafts.js';
import { enqueueJob, claimJob, failJob } from '../src/db/jobs.js';
import { earlierUnfinishedDraft, assignOwnerSequence } from '../src/jobs/ordering.js';

const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';

function webhookRequest(update) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    body: JSON.stringify(update),
  });
}

function dmAudioUpdate({ updateId, messageId }) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      from: { id: OWNER },
      chat: { id: OWNER, type: 'private' },
      audio: {
        file_id: `file-${messageId}`,
        file_unique_id: `uniq-${messageId}`,
        duration: 200,
        file_size: 1024,
        mime_type: 'audio/mpeg',
        file_name: 'Song.mp3',
        title: 'Song',
        performer: 'Artist',
      },
    },
  };
}

async function runQueue(env, body) {
  const calls = { acked: 0, retried: 0, retryDelay: null };
  await worker.queue(
    {
      messages: [
        {
          body,
          ack() {
            calls.acked++;
          },
          retry(opts) {
            calls.retried++;
            calls.retryDelay = opts?.delaySeconds ?? null;
          },
        },
      ],
    },
    env
  );
  return calls;
}

async function seedDraftRow(env, { sequence, status, messageId }) {
  const id = crypto.randomUUID();
  await createDraft(env.DB, {
    id,
    ownerId: OWNER,
    fileId: 'file-1',
    chatId: OWNER,
    messageId,
    idempotencyKey: `telegram:${id}`,
    ownerSequence: sequence,
  });
  await env.DB.prepare('UPDATE drafts SET status = ? WHERE id = ?').bind(status, id).run();
  await env.DB.prepare(`INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status) VALUES (?, ?, ?, 'pending')`)
    .bind(id, String(OWNER), messageId)
    .run();
  return id;
}

test('assignOwnerSequence allocates increasing numbers per owner, atomically', async () => {
  const env = fakeEnv();
  assert.equal(await assignOwnerSequence(env.DB, OWNER), 1);
  assert.equal(await assignOwnerSequence(env.DB, OWNER), 2);
  assert.equal(await assignOwnerSequence(env.DB, 999), 1, 'sequences are per-owner');
  assert.equal(await assignOwnerSequence(env.DB, OWNER), 3);
});

test('DM drafts receive increasing owner_sequence values in arrival order', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const stub = stubExternal({});
  try {
  await worker.fetch(webhookRequest(dmAudioUpdate({ updateId: 1, messageId: 10 })), env);
  await worker.fetch(webhookRequest(dmAudioUpdate({ updateId: 2, messageId: 11 })), env);
  } finally {
    stub.restore();
  }
  const rows = await env.DB.prepare('SELECT owner_sequence FROM drafts ORDER BY owner_sequence').all();
  assert.deepEqual(rows.results.map((r) => r.owner_sequence), [1, 2]);
});

test('earlierUnfinishedDraft returns the earliest unfinished draft, and failed drafts do not block', async () => {
  const env = fakeEnv();
  const first = await seedDraftRow(env, { sequence: 1, status: 'failed', messageId: 1 });
  const second = await seedDraftRow(env, { sequence: 2, status: 'processing', messageId: 2 });
  const third = await seedDraftRow(env, { sequence: 3, status: 'received', messageId: 3 });
  void first;
  const secondDraft = await getDraft(env.DB, second);
  assert.equal(await earlierUnfinishedDraft(env.DB, secondDraft), null, 'a failed earlier draft does not block');
  const thirdDraft = await getDraft(env.DB, third);
  const blocker = await earlierUnfinishedDraft(env.DB, thirdDraft);
  assert.equal(blocker.id, second, 'the earliest unfinished earlier draft blocks');
  // A draft without a sequence (legacy row) is never blocked.
  const legacy = await seedDraftRow(env, { sequence: null, status: 'received', messageId: 4 });
  // createDraft with null sequence: overwrite to NULL to simulate legacy.
  await env.DB.prepare('UPDATE drafts SET owner_sequence = NULL WHERE id = ?').bind(legacy).run();
  assert.equal(await earlierUnfinishedDraft(env.DB, await getDraft(env.DB, legacy)), null);
});

test('queue gate: a later draft retries without claiming while an earlier draft is unfinished', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
  const firstId = await seedDraftRow(env, { sequence: 1, status: 'received', messageId: 21 });
  const secondId = await seedDraftRow(env, { sequence: 2, status: 'received', messageId: 22 });
  // Both drafts need downloadable bytes + metadata for processing.
  for (const id of [firstId, secondId]) {
    await env.DB.prepare('UPDATE drafts SET metadata_json = ? WHERE id = ?')
      .bind(JSON.stringify({ fields: {}, duration_seconds: 200, filename: 'Song.mp3', mime_type: 'audio/mpeg', ext: 'mp3', telegram_title: 'T', telegram_performer: 'A' }), id)
      .run();
  }
  const job1 = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: firstId, ext: 'mp3' } });
  const job2 = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: secondId, ext: 'mp3' } });

  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: new Map() });
  try {
    const gated = await runQueue(env, { jobId: job2, draftId: secondId });
    assert.equal(gated.retried, 1, 'the later job must retry');
    assert.equal(gated.retryDelay, 60);
    assert.equal(gated.acked, 0);
    const job2Row = await env.DB.prepare('SELECT status, attempts FROM jobs WHERE id = ?').bind(job2).first();
    assert.equal(job2Row.status, 'queued', 'the gate must not claim or fail the job');
    assert.equal(job2Row.attempts, 0, 'no attempt is burned while gated');

    const first = await runQueue(env, { jobId: job1, draftId: firstId });
    assert.equal(first.acked, 1);
    assert.equal((await getDraft(env.DB, firstId)).status, 'awaiting_review');

    const second = await runQueue(env, { jobId: job2, draftId: secondId });
    assert.equal(second.acked, 1);
    assert.equal((await getDraft(env.DB, secondId)).status, 'awaiting_review');
  } finally {
    stub.restore();
  }
});

test('queue gate finishes jobs whose draft is missing, and legacy jobs without draft_id', async () => {
  const env = fakeEnv();
  const missingJob = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: 'no-such-draft', ext: 'mp3' } });
  const legacyJob = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { ext: 'mp3' } });
  assert.equal((await runQueue(env, { jobId: missingJob, draftId: 'no-such-draft' })).acked, 1);
  assert.equal((await runQueue(env, { jobId: legacyJob })).acked, 1);
  for (const jobId of [missingJob, legacyJob]) {
    assert.equal((await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(jobId).first()).status, 'succeeded');
  }
});

test('lease recovery: a claimed job cannot be re-claimed until its lease expires', async () => {
  const env = fakeEnv();
  const jobId = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: 'x', ext: 'mp3' } });
  assert.ok(await claimJob(env.DB, jobId, 120), 'first claim succeeds');
  assert.equal(await claimJob(env.DB, jobId, 120), null, 'a leased job cannot be claimed again');
  // Lease recovery: a job returned to 'queued' with an expired lease
  // (e.g. after failJob, which clears the lease) can be claimed again.
  await env.DB.prepare('UPDATE jobs SET status = ?, lease_until = ? WHERE id = ?')
    .bind('queued', new Date(Date.now() - 1000).toISOString(), jobId)
    .run();
  assert.ok(await claimJob(env.DB, jobId, 120), 'an expired lease can be reclaimed');
});

test('dead-letter after max attempts: a persistently failing job is acked and marked dead', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  await seedDropboxAccount(env.DB);
  const draftId = await seedDraftRow(env, { sequence: 1, status: 'received', messageId: 31 });
  await env.DB.prepare('UPDATE drafts SET metadata_json = ? WHERE id = ?')
    .bind(JSON.stringify({ fields: {}, duration_seconds: 200, filename: 'Song.mp3', mime_type: 'audio/mpeg', ext: 'mp3' }), draftId)
    .run();
  const jobId = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: draftId, ext: 'mp3' }, maxAttempts: 1 });
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }), telegramFailDownload: true });
  try {
    const calls = await runQueue(env, { jobId, draftId });
    assert.equal(calls.acked, 1, 'a dead job is acknowledged, not retried forever');
    assert.equal(calls.retried, 0);
    assert.equal((await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(jobId).first()).status, 'dead');
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM error_log').first()).n >= 1, true);
  } finally {
    stub.restore();
  }
  void failJob;
});
