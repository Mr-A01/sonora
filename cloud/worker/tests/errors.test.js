/**
 * Structured errors: codes, recording, /errors and /status rendering.
 * No secrets may appear in any rendered output.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, stubExternal } from './harness.js';
import { ERROR_CODES, recordError } from '../src/services/errors.js';
import { renderErrorsText, renderStatusText } from '../src/services/menus.js';

const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';

function webhookRequest(update) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    body: JSON.stringify(update),
  });
}

test('error codes carry retryable flags', () => {
  assert.deepEqual(Object.keys(ERROR_CODES).sort(), [
    'ai_metadata_failed',
    'dropbox_auth_failed',
    'dropbox_upload_failed',
    'metadata_validation_failed',
    'queue_claim_conflict',
    'telegram_download_failed',
    'track_publish_failed',
  ]);
  assert.equal(ERROR_CODES.telegram_download_failed.retryable, true);
  assert.equal(ERROR_CODES.dropbox_upload_failed.retryable, true);
  assert.equal(ERROR_CODES.ai_metadata_failed.retryable, true);
  assert.equal(ERROR_CODES.dropbox_auth_failed.retryable, false);
  assert.equal(ERROR_CODES.track_publish_failed.retryable, false);
});

test('recordError inserts code + category and truncates long messages', async () => {
  const env = fakeEnv();
  await recordError(env.DB, {
    code: 'telegram_download_failed',
    category: 'telegram_download',
    stage: 'download',
    trackId: 'track-1',
    message: 'x'.repeat(1000),
  });
  const row = await env.DB.prepare('SELECT * FROM error_log').first();
  assert.equal(row.code, 'telegram_download_failed');
  assert.equal(row.category, 'telegram_download');
  assert.equal(row.track_id, 'track-1');
  assert.equal(row.message.length, 800);
});

test('renderErrorsText truncates messages to 120 chars and shows dead-job count', () => {
  const rows = [
    { code: 'dropbox_upload_failed', category: 'dropbox_upload', track_id: 'track-abcdef', message: 'm'.repeat(200), created_at: '2026-01-01T00:00:00Z' },
    { code: null, category: 'other', track_id: null, message: 'short', created_at: '2026-01-01T00:01:00Z' },
  ];
  const text = renderErrorsText(rows, 3);
  assert.match(text, /dropbox_upload_failed/);
  assert.match(text, /track-ab/);
  assert.match(text, /Dead jobs: 3/);
  const firstLine = text.split('\n').find((l) => l.includes('dropbox_upload_failed'));
  assert.ok(firstLine.length <= 120 + 60, 'long messages are truncated');
  assert.equal(renderErrorsText([], 0).includes('No errors recorded.'), true);
});

test('/errors command shows the last 10 errors and the dead-job count', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  for (let i = 0; i < 3; i++) {
    await recordError(env.DB, { code: 'ai_metadata_failed', category: 'ai_metadata', stage: 'metadata', trackId: `t${i}`, message: `failure ${i}` });
  }
  await env.DB.prepare(`INSERT INTO jobs (id, type, status, max_attempts) VALUES ('j1', 'import', 'dead', 5)`).run();
  const stub = stubExternal({});
  try {
    const body = await (
      await worker.fetch(
        webhookRequest({
          update_id: 1,
          message: { message_id: 1, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, text: '/errors' },
        }),
        env
      )
    ).json();
    assert.equal(body.errors, true);
    const texts = stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body?.text || '');
    assert.equal(texts.length, 1);
    assert.match(texts[0], /ai_metadata_failed/);
    assert.match(texts[0], /Dead jobs: 1/);
    assert.doesNotMatch(texts[0], /123456:test-bot-token/);
  } finally {
    stub.restore();
  }
});

test('/status output contains no secret names or values', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const stub = stubExternal({});
  try {
    await worker.fetch(
      webhookRequest({
        update_id: 1,
        message: { message_id: 1, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, text: '/status' },
      }),
      env
    );
    const texts = stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body?.text || '');
    const joined = texts.join('\n');
    assert.doesNotMatch(joined, /TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET|TOKEN_ENCRYPTION_KEY|DROPBOX_APP_SECRET/);
    assert.doesNotMatch(joined, /777001/, 'owner ids are never rendered');
    assert.equal(renderStatusText({ checks: [], owner_configured: false }).includes('Owner configured: no'), true);
  } finally {
    stub.restore();
  }
});
