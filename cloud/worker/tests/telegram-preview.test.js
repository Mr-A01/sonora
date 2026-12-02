/**
 * Rich preview (cover photo + full fields), rate-limited progress, and
 * publish idempotency. All provider calls stubbed; no sendAudio exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { telegram } from '../src/services/telegram.js';
import { buildPreviewText, previewKeyboard } from '../src/services/drafts.js';
import { queueCallback } from '../src/services/menus.js';

const OWNER = 777001;
const SECRET = 'secret-token-abcdefghijklmnop';

function ownerEnv(overrides = {}) {
  return fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}`, DROPBOX_APP_KEY: 'app-key', ...overrides });
}

function webhookRequest(update, secret = SECRET) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  });
}

function dmAudioUpdate({ updateId = 1, messageId = 10, filename = 'Aurora - Night Signal.mp3', title = 'Night Signal', performer = 'Aurora', fileSize = 1024 * 1024 } = {}) {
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
        file_size: fileSize,
        mime_type: 'audio/mpeg',
        file_name: filename,
        title,
        performer,
      },
    },
  };
}

function callbackUpdate({ updateId, fromId = OWNER, data, messageId = 4242 }) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: fromId },
      message: { message_id: messageId, chat: { id: OWNER, type: 'private' } },
      data,
    },
  };
}

async function runQueue(env, body) {
  const calls = { acked: 0, retried: 0 };
  await worker.queue(
    { messages: [{ body, ack() { calls.acked++; }, retry() { calls.retried++; } }] },
    env
  );
  return calls;
}

/** Drives one DM audio file to awaiting_review; caller restores the stub. */
async function driveToReview({ bytes, updateOverrides = {} } = {}) {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  const res = await worker.fetch(webhookRequest(dmAudioUpdate(updateOverrides)), env);
  const body = await res.json();
  assert.ok(body.jobId && body.draftId);
  await runQueue(env, { jobId: body.jobId, draftId: body.draftId });
  const draft = await getDraft(env.DB, body.draftId);
  return { env, store, stub, draft, body };
}

function previewRequests(stub) {
  return stub.requests.filter((r) =>
    (r.url.includes('/sendMessage') || r.url.includes('/sendPhoto')) && (r.body?.text || '').includes('Draft preview')
  );
}

// --- Adapter: sendPhoto / editMessageReplyMarkup ---

test('telegram.sendPhoto posts multipart with caption and keyboard, stubbed offline', async () => {
  const env = fakeEnv();
  const stub = stubExternal({});
  try {
    const result = await telegram.sendPhoto(env, OWNER, makeJpeg(), {
      caption: 'Draft preview — test',
      replyMarkup: previewKeyboard('draft-1'),
      filename: 'cover.jpg',
      mime: 'image/jpeg',
    });
    assert.equal(result.message_id, 4242);
    const req = stub.requests.find((r) => r.url.includes('/sendPhoto'));
    assert.ok(req, 'sendPhoto must hit the Bot API sendPhoto endpoint');
    assert.equal(req.photo, true);
    assert.equal(req.body.caption, 'Draft preview — test');
    assert.ok(req.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'sonora:draft-1:approve'));
  } finally {
    stub.restore();
  }
});

test('telegram.editMessageReplyMarkup posts a keyboard-only edit', async () => {
  const env = fakeEnv();
  const stub = stubExternal({});
  try {
    await telegram.editMessageReplyMarkup(env, OWNER, 4242, { inline_keyboard: [[{ text: 'Back', callback_data: 'sonoraq:nav_home:nav:0' }]] });
    const req = stub.requests.find((r) => r.url.includes('/editMessageReplyMarkup'));
    assert.ok(req);
    assert.equal(req.body.reply_markup.inline_keyboard[0][0].text, 'Back');
  } finally {
    stub.restore();
  }
});

// --- Rich preview ---

test('cover present: preview is a photo with all fields, a signed audio button, and no secrets or paths', async () => {
  const bytes = makeMp3({
    seconds: 200,
    id3: { title: 'Night Signal', artist: 'Aurora', album: 'Northern Lights', year: '2024', cover: makeJpeg() },
  });
  const { env, stub, draft } = await driveToReview({ bytes });
  try {
    assert.equal(draft.status, 'awaiting_review');
    const previews = previewRequests(stub);
    assert.equal(previews.length, 1);
    const photo = previews[0];
    assert.ok(photo.url.includes('/sendPhoto'), 'the preview must be a photo when cover bytes exist');
    assert.equal(stub.requests.filter((r) => r.url.includes('/sendAudio')).length, 0, 'audio is never sent via sendAudio');
    const caption = photo.body.text;
    for (const fragment of ['Title: Night Signal', 'Artist: Aurora', 'Album: Northern Lights', 'Year: 2024', 'Duration: 3:20', 'File size:', 'Format: MP3', 'Cover: present', 'Status: Ready for review']) {
      assert.match(caption, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), fragment);
    }
    assert.doesNotMatch(caption, /dropbox|\/SONORA\/|token|secret/i, 'no tokens, paths, or provider names in the caption');
    const buttons = photo.body.reply_markup.inline_keyboard.flat();
    const urlButton = buttons.find((b) => b.url);
    assert.ok(urlButton, 'the signed Preview audio button stays alongside the photo');
    assert.match(urlButton.url, new RegExp(`^https://sonora-cloud\\.test\\.workers\\.dev/api/preview/${draft.id}\\?exp=\\d+&sig=[0-9a-f]{64}$`));
    assert.doesNotMatch(urlButton.url, /token|dropbox/i);
    // The draft row records the photo message as its preview message.
    assert.equal(draft.preview_message_id, 4242);
  } finally {
    stub.restore();
  }
});

test('cover absent: preview is a text message with all fields and no photo request', async () => {
  const { stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } }) });
  try {
    const previews = previewRequests(stub);
    assert.equal(previews.length, 1);
    assert.ok(previews[0].url.includes('/sendMessage'), 'no cover means the text preview');
    assert.equal(stub.requests.filter((r) => r.url.includes('/sendPhoto')).length, 0);
    assert.match(previews[0].body.text, /Cover: absent/);
    assert.match(previews[0].body.text, /Format: MP3/);
    assert.match(previews[0].body.text, /File size:/);
  } finally {
    stub.restore();
  }
});

test('a failed photo send falls back to the text preview and the draft still reaches review', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  const stubFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/sendPhoto')) {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: wrong file identifier' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return stubFetch(url, init);
  };
  try {
    const body = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
    await runQueue(env, { jobId: body.jobId, draftId: body.draftId });
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'awaiting_review');
    const previews = previewRequests(stub);
    assert.equal(previews.length, 1, 'exactly one preview after the fallback');
    assert.ok(previews[0].url.includes('/sendMessage'), 'the fallback is the text preview');
    assert.match(previews[0].body.text, /Draft preview/);
  } finally {
    globalThis.fetch = stubFetch;
    stub.restore();
  }
});

test('buildPreviewText includes format, file size, and status for every draft state', () => {
  const base = { metadata_json: JSON.stringify({ fields: { title: { value: 'T', provenance: 'extracted' } }, duration_seconds: 61, file_size_bytes: 2048, ext: 'flac', cover_present: false }) };
  for (const [status, label] of [['awaiting_review', 'Ready for review'], ['published', 'Published'], ['failed', 'Failed']]) {
    const text = buildPreviewText({ ...base, status });
    assert.match(text, /Format: FLAC/);
    assert.match(text, /File size: 2\.0 KB/);
    assert.match(text, new RegExp(`Status: ${label}`));
  }
  const noFormat = buildPreviewText({ status: 'awaiting_review', metadata_json: '{}' });
  assert.match(noFormat, /Format: unknown/);
  assert.match(noFormat, /Duration: unknown/);
});

// --- Rate-limited progress ---

test('progress uses one status message, edited only on transitions, never claiming publish early', async () => {
  const { stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } }),
  });
  try {
    assert.equal(draft.status, 'awaiting_review');
    const statusSends = stub.requests.filter(
      (r) => r.url.includes('/sendMessage') && (r.body?.text || '').startsWith('Import status:')
    );
    assert.equal(statusSends.length, 1, 'exactly one status message is created per draft');
    const statusEdits = stub.requests.filter(
      (r) => r.url.includes('/editMessageText') && (r.body?.text || '').startsWith('Import status:')
    );
    assert.ok(statusEdits.some((r) => r.body.text.includes('Processing metadata')), 'processing transition edits the status message');
    assert.ok(statusEdits.some((r) => r.body.text.includes('Ready for review')), 'review transition edits the status message');
    const allStatusText = [...statusSends, ...statusEdits].map((r) => r.body.text).join('\n');
    assert.doesNotMatch(allStatusText, /Published/, 'progress never claims publish before it happened');
    assert.doesNotMatch(allStatusText, /Uploading to Dropbox/, 'no invented upload substate');
    const meta = JSON.parse(draft.metadata_json);
    assert.ok(meta.status_message_id, 'the status message id is persisted in metadata_json (no schema change)');
    assert.equal(meta.fields.title.value, 'T', 'the progress id does not disturb metadata fields');
  } finally {
    stub.restore();
  }
});

test('a failed import edits the one status message to Failed without creating a second one', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, telegramFailDownload: true, dropboxStore: store });
  try {
    const body = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
    const calls = await runQueue(env, { jobId: body.jobId, draftId: body.draftId });
    assert.equal(calls.retried, 1);
    assert.equal((await getDraft(env.DB, body.draftId)).status, 'failed');
    const statusSends = stub.requests.filter(
      (r) => r.url.includes('/sendMessage') && (r.body?.text || '').startsWith('Import status:')
    );
    assert.equal(statusSends.length, 1, 'failure must not create a second status message');
    assert.ok(
      stub.requests.some((r) => r.url.includes('/editMessageText') && (r.body?.text || '').includes('Import status: Failed')),
      'the status message is edited to Failed'
    );
  } finally {
    stub.restore();
  }
});

// --- Publish idempotency + metadata editing ---

test('approve twice (duplicate delivery) publishes one ready row; the second answer is Already published', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora' } }),
  });
  try {
    const draftId = draft.id;
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 100, data: `sonora:${draftId}:approve` })), env);
    assert.equal((await getDraft(env.DB, draftId)).status, 'published');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 101, data: `sonora:${draftId}:approve` })), env);
    const answers = stub.requests.filter((r) => r.url.includes('/answerCallbackQuery')).map((r) => r.body.text);
    assert.ok(answers.includes('Already published.'));
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM tracks WHERE status='ready'").first()).n, 1);
    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.equal(manifest.tracks.length, 1);
    // A third, redelivered approval with yet another update id: still one row.
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 102, data: `sonora:${draftId}:approve` })), env);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM tracks WHERE status='ready'").first()).n, 1);
  } finally {
    stub.restore();
  }
});

test('per-field metadata editing never overwrites unrelated fields', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'Old Title', artist: 'Old Artist', album: 'Old Album' } }),
  });
  try {
    const draftId = draft.id;
    const before = JSON.parse((await getDraft(env.DB, draftId)).metadata_json);
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 50, data: `sonora:${draftId}:edit_field:genre` })), env);
    const applied = await (
      await worker.fetch(
        webhookRequest({
          update_id: 51,
          message: { message_id: 20, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, text: 'Phonk' },
        }),
        env
      )
    ).json();
    assert.equal(applied.edit, 'applied');
    const after = JSON.parse((await getDraft(env.DB, draftId)).metadata_json);
    assert.equal(after.fields.genre.value, 'Phonk');
    assert.equal(after.fields.genre.provenance, 'user-confirmed');
    assert.deepEqual(after.fields.title, before.fields.title, 'title is untouched');
    assert.deepEqual(after.fields.artist, before.fields.artist, 'artist is untouched');
    assert.deepEqual(after.fields.album, before.fields.album, 'album is untouched');
  } finally {
    stub.restore();
  }
});

test('a failed draft preview offers Retry/Discard and the draft-namespace retry works', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const draftId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key, owner_sequence, failure_reason)
       VALUES (?, ?, 'file-1', ?, 99, 'telegram_dm', 'failed', ?, ?, 1, 'boom')`
    )
      .bind(draftId, String(OWNER), String(OWNER), JSON.stringify({ fields: {}, filename: 'draft.mp3', ext: 'mp3' }), `upd-${draftId}`)
      .run();
    await env.DB.prepare(`INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status) VALUES (?, ?, ?, 'processing')`)
      .bind(draftId, String(OWNER), 99)
      .run();
    // Queue review of the failed draft: preview with Retry/Discard.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('queue_review', draftId, 0) })),
      env
    );
    const edit = stub.requests.filter((r) => r.url.includes('/editMessageText')).at(-1);
    assert.match(edit.body.text, /Failure: boom/);
    const callbacks = edit.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(callbacks.includes(`sonora:${draftId}:retry`));
    assert.ok(callbacks.includes(`sonora:${draftId}:discard`));
    assert.ok(!callbacks.some((d) => d?.includes(':approve')));
    // Retry through the draft namespace (the preview's own button).
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 2, data: `sonora:${draftId}:retry` })),
      env
    );
    assert.equal((await getDraft(env.DB, draftId)).status, 'received');
    assert.ok(env.IMPORT_QUEUE.sent.some((m) => m.draftId === draftId), 'retry enqueues a new import job');
  } finally {
    stub.restore();
  }
});
