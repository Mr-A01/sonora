/**
 * Security boundaries: no admin surface, no secret leakage in public
 * responses, and no track detail for unauthorized users.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { fakeEnv, stubExternal, seedDropboxAccount } from './harness.js';

const workerDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';

function webhookRequest(update) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
    body: JSON.stringify(update),
  });
}

test('no /api/admin routes are registered in the Worker entrypoint', async () => {
  const indexSrc = readFileSync(join(workerDir, 'src/index.js'), 'utf8');
  assert.doesNotMatch(indexSrc, /\/api\/admin/);
  assert.doesNotMatch(indexSrc, /handleAdmin|requireAdmin|sessionResponse|SESSION_COOKIE|readJson/);
  const env = fakeEnv();
  for (const path of ['/api/admin/me', '/api/admin/dashboard', '/api/admin/tracks', '/api/admin/dropbox/accounts', '/api/admin/health', '/api/admin/bootstrap', '/api/admin/login']) {
    const res = await worker.fetch(new Request(`https://sonora.test${path}`), env);
    assert.equal(res.status, 404, path);
  }
  const post = await worker.fetch(
    new Request('https://sonora.test/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
    env
  );
  assert.equal(post.status, 404);
});

test('health and manifest responses contain no secret names or values', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    const health = await worker.fetch(new Request('https://sonora.test/api/health'), env);
    const healthText = await health.text();
    assert.doesNotMatch(healthText, /123456:test-bot-token|test-encryption-key|dbx-test-token/);
    assert.doesNotMatch(healthText, /TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET|TOKEN_ENCRYPTION_KEY|DROPBOX_APP_SECRET|GROQ/);
    assert.doesNotMatch(healthText, /groq|transcription_provider/);
    const body = JSON.parse(healthText);
    assert.equal(body.owner_configured, true, 'owner configuration is a boolean, never ids');
    assert.ok(!('groq_enabled' in body));
    assert.ok(!('transcription_provider' in body));

    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).text();
    assert.doesNotMatch(manifest, /123456:test-bot-token|dbx-test-token|dropboxapi/);
  } finally {
    stub.restore();
  }
});

test('unauthorized users get no track detail via commands or callbacks', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const trackId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO tracks (id, title, artist, status, duration_seconds) VALUES (?, 'Secret Song', 'Secret Artist', 'ready', 200)`)
    .bind(trackId)
    .run();
  const stub = stubExternal({});
  try {
    await worker.fetch(
      webhookRequest({
        update_id: 1,
        message: { message_id: 1, from: { id: 424242 }, chat: { id: 424242, type: 'private' }, text: '/library' },
      }),
      env
    );
    const texts = stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body?.text || '');
    assert.equal(texts.length, 1);
    assert.doesNotMatch(texts[0], /Secret Song|Secret Artist/);
    // Callback for a published track from a non-owner: generic answer, no detail.
    await worker.fetch(
      webhookRequest({
        update_id: 2,
        callback_query: {
          id: 'cq-2',
          from: { id: 424242 },
          message: { message_id: 5, chat: { id: 424242, type: 'private' } },
          data: `sonoraq:lib_details:${trackId}:0`,
        },
      }),
      env
    );
    const answers = stub.requests.filter((r) => r.url.includes('/answerCallbackQuery'));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].body.text, 'Not available.');
    assert.equal(stub.requests.filter((r) => r.url.includes('/editMessageText')).length, 0);
  } finally {
    stub.restore();
  }
});

test('Worker source contains no removed secret/provider references', () => {
  const { readdirSync, statSync } = requireFs();
  const banned = ['ADMIN_BOOTSTRAP_TOKEN', 'GROQ', 'TRANSCRIBE', 'CF_WHISPER', 'CLEANUP_MODEL', 'PREVIEW_MAX_SECONDS', 'TRANSCRIPTION_PROVIDER'];
  const hits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.js')) {
        const text = readFileSync(full, 'utf8');
        for (const word of banned) if (text.includes(word)) hits.push(`${full}: ${word}`);
      }
    }
  };
  walk(join(workerDir, 'src'));
  assert.deepEqual(hits, [], 'removed names must not remain in Worker source');
  const wrangler = readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8');
  for (const word of banned) assert.ok(!wrangler.includes(word), `wrangler.jsonc must not mention ${word}`);
  const devVars = readFileSync(join(workerDir, '.dev.vars.example'), 'utf8');
  for (const word of banned) assert.ok(!devVars.includes(word), `.dev.vars.example must not mention ${word}`);
});

function requireFs() {
  return { readdirSync, statSync };
}
import { readdirSync, statSync } from 'node:fs';
