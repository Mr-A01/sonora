/**
 * Owner-only Telegram draft workflow. All provider calls are stubbed:
 * nothing here talks to Telegram, Dropbox, or Cloudflare for real.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft, transitionDraft } from '../src/db/drafts.js';
import { enqueueJob } from '../src/db/jobs.js';
import { validateOwnerConfig, isOwner } from '../src/services/owner.js';
import { parseCallbackData, validateEdit } from '../src/services/drafts.js';

const OWNER = 777001;
const OTHER_OWNER = 888002;
const SECRET = 'secret-token-abcdefghijklmnop';

function ownerEnv(overrides = {}) {
  return fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER},${OTHER_OWNER}`, ...overrides });
}

function webhookRequest(update, secret = SECRET) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  });
}

function dmAudioUpdate({
  updateId = 1,
  messageId = 10,
  chatId = OWNER,
  fromId = OWNER,
  fileSize = 1024 * 1024,
  duration = 200,
  filename = 'Aurora - Night Signal.mp3',
  mime = 'audio/mpeg',
  title = 'Night Signal',
  performer = 'Aurora',
} = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      from: { id: fromId },
      chat: { id: chatId, type: 'private' },
      audio: {
        file_id: `file-${messageId}`,
        file_unique_id: `uniq-${messageId}`,
        duration,
        file_size: fileSize,
        mime_type: mime,
        file_name: filename,
        title,
        performer,
      },
    },
  };
}

function dmTextUpdate({ updateId, messageId, chatId = OWNER, fromId = OWNER, text }) {
  return {
    update_id: updateId,
    message: { message_id: messageId, from: { id: fromId }, chat: { id: chatId, type: 'private' }, text },
  };
}

function callbackUpdate({ updateId, fromId = OWNER, data, chatId = OWNER, messageId = 4242, hasPhoto = false }) {
  const message = { message_id: messageId, chat: { id: chatId, type: 'private' }, text: 'Draft preview' };
  if (hasPhoto) {
    delete message.text;
    message.caption = 'Draft preview';
    message.photo = [{ file_id: 'cover-file', file_unique_id: 'cover-unique', width: 100, height: 100 }];
  }
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: fromId },
      message,
      data,
    },
  };
}

function sentMessages(stub, urlPart) {
  return stub.requests.filter((r) => r.url.includes(urlPart));
}

function botTexts(stub, urlPart) {
  return sentMessages(stub, urlPart).map((r) => r.body?.text || '');
}

/** Runs one queue message through the real consumer; returns ack/retry counts. */
async function runQueue(env, body) {
  const calls = { acked: 0, retried: 0 };
  await worker.queue(
    {
      messages: [
        {
          body,
          ack() {
            calls.acked++;
          },
          retry() {
            calls.retried++;
          },
        },
      ],
    },
    env
  );
  return calls;
}

/**
 * Drives one DM audio file all the way to awaiting_review. The stub stays
 * active; the caller restores it. Returns env, store, stub, draft, body.
 */
async function driveToReview({ bytes, updateOverrides = {}, queueOverrides = {}, telegramFailCaption = false } = {}) {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store, telegramFailCaption });
  const res = await worker.fetch(webhookRequest(dmAudioUpdate(updateOverrides)), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.ok(body.jobId, `DM must enqueue a job: ${JSON.stringify(body)}`);
  assert.ok(body.draftId, 'DM must return the draft id');
  await runQueue(env, { jobId: body.jobId, draftId: body.draftId, ...queueOverrides });
  const draft = await getDraft(env.DB, body.draftId);
  return { env, store, stub, draft, body };
}

test('migration 0003 creates the drafts table and extends telegram_updates', async () => {
  const env = fakeEnv();
  const sql = env.DB.raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='drafts'").get();
  assert.match(sql.sql, /awaiting_review/);
  assert.match(sql.sql, /idempotency_key\s+TEXT NOT NULL UNIQUE/);
  assert.match(sql.sql, /UNIQUE \(telegram_chat_id, telegram_message_id\)/);
  const columns = env.DB.raw.prepare('PRAGMA table_info(telegram_updates)').all();
  assert.ok(columns.some((c) => c.name === 'processed_at'), 'telegram_updates gains processed_at');
});

test('owner allowlist: valid config, empty fail-closed, malformed rejected', () => {
  assert.deepEqual(validateOwnerConfig({ TELEGRAM_OWNER_IDS: '777001, 888002' }), {
    ok: true,
    ids: ['777001', '888002'],
    error: null,
  });
  assert.equal(validateOwnerConfig({}).ok, false);
  assert.equal(validateOwnerConfig({ TELEGRAM_OWNER_IDS: '' }).ok, false);
  assert.equal(validateOwnerConfig({ TELEGRAM_OWNER_IDS: 'abc' }).ok, false);
  assert.match(validateOwnerConfig({ TELEGRAM_OWNER_IDS: 'abc' }).error, /numeric/);
  assert.equal(isOwner({ TELEGRAM_OWNER_IDS: '777001' }, 777001), true);
  assert.equal(isOwner({ TELEGRAM_OWNER_IDS: '777001' }, '777001'), true);
  assert.equal(isOwner({ TELEGRAM_OWNER_IDS: '777001' }, 42), false);
  assert.equal(isOwner({}, 777001), false, 'unset allowlist allows nobody');
  assert.equal(isOwner({ TELEGRAM_OWNER_IDS: 'abc' }, 777001), false, 'malformed allowlist allows nobody');
});

test('non-owner DM audio gets a generic refusal and creates nothing', async () => {
  const env = ownerEnv();
  const store = new Map();
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }), dropboxStore: store });
  try {
    const body = await (await worker.fetch(webhookRequest(dmAudioUpdate({ fromId: 424242 })), env)).json();
    assert.equal(body.ignored, true);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tracks').first()).n, 0);
    assert.equal(env.IMPORT_QUEUE.sent.length, 0);
    const replies = botTexts(stub, '/sendMessage');
    assert.equal(replies.length, 1);
    assert.match(replies[0], /private/);
    assert.doesNotMatch(replies[0], /draft|track|library|Night Signal/i);
  } finally {
    stub.restore();
  }
});

test('empty allowlist refuses DM ingestion for everyone (fail closed)', async () => {
  const env = fakeEnv();
  const body = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
  assert.equal(body.ignored, true);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
  assert.equal(env.IMPORT_QUEUE.sent.length, 0);
});

test('duplicate DM delivery creates one draft and one job', async () => {
  const env = ownerEnv();
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }) });
  try {
    const first = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
    const second = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
    assert.equal(second.duplicate, true);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 1);
    assert.equal(env.IMPORT_QUEUE.sent.length, 1);
    assert.equal(first.draftId, (await env.DB.prepare('SELECT id FROM drafts').first()).id);
  } finally {
    stub.restore();
  }
});

test('state machine: legal transitions move, illegal ones no-op on the current row', async () => {
  const env = fakeEnv();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO drafts (id, owner_id, telegram_chat_id, telegram_message_id, idempotency_key) VALUES (?, ?, ?, ?, ?)`
  )
    .bind(id, String(OWNER), String(OWNER), 1, 'telegram:1')
    .run();
  const moved = await transitionDraft(env.DB, id, ['received'], 'downloading');
  assert.equal(moved.transitioned, true);
  assert.equal(moved.draft.status, 'downloading');
  const illegal = await transitionDraft(env.DB, id, ['awaiting_review'], 'approved');
  assert.equal(illegal.transitioned, false);
  assert.equal(illegal.draft.status, 'downloading', 'an illegal transition must not move the draft');
  const missing = await transitionDraft(env.DB, 'no-such-draft', ['received'], 'downloading');
  assert.equal(missing.transitioned, false);
  assert.equal(missing.draft, null);
});

test('preview shows extracted provenance from tags and filename fallback', async () => {
  const bytes = makeMp3({
    seconds: 200,
    id3: { title: 'Night Signal', artist: 'Aurora', album: 'Northern Lights', cover: makeJpeg() },
  });
  const { env, store, stub, draft } = await driveToReview({
    bytes,
    updateOverrides: { filename: 'Other - Different.mp3' },
  });
  try {
    assert.equal(draft.status, 'awaiting_review');
    assert.ok(store.has(`/SONORA/audio/${draft.id}/original.mp3`));
    assert.ok(store.has(`/SONORA/covers/${draft.id}/cover.jpg`));
    // With cover art the preview is a photo: the caption carries the
    // preview text. Collect preview text from both sendMessage and
    // sendPhoto requests.
    const previewRequests = stub.requests.filter((r) =>
      (r.url.includes('/sendMessage') || r.url.includes('/sendPhoto')) && (r.body?.text || '').includes('Draft preview')
    );
    assert.equal(previewRequests.length, 1, 'exactly one preview message');
    assert.ok(previewRequests[0].url.includes('/sendPhoto'), 'cover art must be sent as a photo');
    assert.equal(previewRequests[0].photo, true, 'a photo part must be present');
    const text = previewRequests[0].body.text;
    assert.match(text, /Title: Night Signal \(extracted\)/);
    assert.match(text, /Artist: Aurora \(extracted\)/);
    assert.match(text, /Album: Northern Lights \(extracted\)/);
    assert.match(text, /Duration: 3:20/);
    assert.match(text, /Cover: present/);
    assert.match(text, /Format: MP3/);
    assert.match(text, /Status: Ready for review/);
    assert.doesNotMatch(text, /Lyrics:/, 'no lyrics are extracted or shown');
    assert.doesNotMatch(text, /dropbox|\/SONORA\//i, 'no storage paths or provider names leak into the preview');
    assert.match(text, /nothing is published automatically/i);
    // Callback data carries ids and actions only, never metadata values.
    // (The keyboard also carries a signed Preview audio url button; only
    // callback buttons are asserted here.)
    const send = previewRequests[0];
    const callbackData = send.body.reply_markup.inline_keyboard
      .flat()
      .filter((b) => b.callback_data)
      .map((b) => b.callback_data);
    assert.deepEqual(
      callbackData.sort(),
      [
        `sonora:${draft.id}:approve`,
        `sonora:${draft.id}:discard`,
        `sonora:${draft.id}:edit_meta`,
      ].sort()
    );
    assert.ok(callbackData.every((d) => !d.includes('Night Signal')));
  } finally {
    stub.restore();
  }
});

test('preview uses filename-derived provenance when no tags exist', async () => {
  const { stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200 }),
    updateOverrides: { filename: 'Somebody - Lonely Road.mp3', title: null, performer: null },
  });
  try {
    assert.equal(draft.status, 'awaiting_review');
    const previews = botTexts(stub, '/sendMessage').filter((t) => t.includes('Draft preview'));
    assert.match(previews[0], /Title: Lonely Road \(filename-derived\)/);
    assert.match(previews[0], /Artist: Somebody \(filename-derived\)/);
    assert.match(previews[0], /Cover: absent/);
    assert.match(previews[0], /Format: MP3/);
    assert.match(previews[0], /Status: Ready for review/);
    assert.doesNotMatch(previews[0], /ai-suggested/, 'no AI ran, so the label must not appear');
  } finally {
    stub.restore();
  }
});

test('redelivered queue jobs are safe: no second preview, no duplicate work', async () => {
  const { env, stub, body } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    // Same job again: already finished, so the consumer acks without work.
    const again = await runQueue(env, { jobId: body.jobId, draftId: body.draftId });
    assert.equal(again.acked, 1);
    // A second job row for the same draft (duplicate delivery): skipped.
    const jobId2 = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: body.draftId, ext: 'mp3' } });
    const second = await runQueue(env, { jobId: jobId2, draftId: body.draftId });
    assert.equal(second.acked, 1);
    const previews = botTexts(stub, '/sendMessage').filter((t) => t.includes('Draft preview'));
    assert.equal(previews.length, 1);
  } finally {
    stub.restore();
  }
});

test('metadata edit flow: field keyboard, NFC normalization, user-confirmed provenance', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    const draftId = draft.id;
    // Edit metadata -> field keyboard.
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 50, data: `sonora:${draftId}:edit_meta` })), env);
    const fieldMsg = sentMessages(stub, '/sendMessage').find((r) => (r.body?.text || '').includes('Choose the field'));
    assert.ok(fieldMsg, 'field keyboard message must be sent');
    assert.ok(
      fieldMsg.body.reply_markup.inline_keyboard
        .flat()
        .some((b) => b.callback_data === `sonora:${draftId}:edit_field:title`)
    );
    // Choose title, then reply with alef + maddah (NFC composes to آ).
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 51, data: `sonora:${draftId}:edit_field:title` })),
      env
    );
    const pending = await getDraft(env.DB, draftId);
    assert.equal(pending.pending_edit, 'title');
    // The preview is re-rendered in place with the new value. The job
    // already edited the status message during processing, so count
    // only the edits made after the edit reply.
    const editsBefore = botTexts(stub, '/editMessageText').length;
    const edited2 = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 52, messageId: 20, text: 'ا\u0653واز' })), env)
    ).json();
    assert.equal(edited2.edit, 'applied');
    const after = await getDraft(env.DB, draftId);
    assert.equal(after.pending_edit, null);
    const meta = JSON.parse(after.metadata_json);
    assert.equal(meta.fields.title.value, '\u0622واز', 'NFC must compose alef+maddah into آ');
    assert.equal(meta.fields.title.provenance, 'user-confirmed');
    // The preview is re-rendered in place with the new value.
    const edits = botTexts(stub, '/editMessageText').slice(editsBefore);
    assert.equal(edits.length, 1);
    assert.match(edits[0], /Title: آواز \(user-confirmed\)/);
  } finally {
    stub.restore();
  }
});

test('edit_lyrics callback is unknown and changes nothing', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    const draftId = draft.id;
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 60, data: `sonora:${draftId}:edit_lyrics` })), env);
    const answers = sentMessages(stub, '/answerCallbackQuery').map((r) => r.body.text);
    assert.ok(answers.includes('Not available.'));
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
    assert.equal((await getDraft(env.DB, draftId)).lyrics, null);
  } finally {
    stub.restore();
  }
});

test('invalid edits are rejected and /cancel clears the pending edit', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    const draftId = draft.id;
    // Invalid edit: blank title is rejected and pending_edit stays set.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 62, data: `sonora:${draftId}:edit_field:title` })),
      env
    );
    const rejected = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 63, messageId: 22, text: '   ' })), env)
    ).json();
    assert.equal(rejected.edit, 'rejected');
    assert.equal((await getDraft(env.DB, draftId)).pending_edit, 'title');
    const rejectionTexts = botTexts(stub, '/sendMessage');
    assert.ok(rejectionTexts.some((t) => t.includes('not accepted')));

    // /cancel clears the pending edit.
    const cancelled = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 64, messageId: 23, text: '/cancel' })), env)
    ).json();
    assert.equal(cancelled.edit, 'cancelled');
    assert.equal((await getDraft(env.DB, draftId)).pending_edit, null);
  } finally {
    stub.restore();
  }
});

test('year edit validates range, accepts empty to clear; genre length is enforced', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    const draftId = draft.id;
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 70, data: `sonora:${draftId}:edit_field:year` })),
      env
    );
    const bad = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 71, messageId: 30, text: 'abc' })), env)
    ).json();
    assert.equal(bad.edit, 'rejected');
    const good = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 72, messageId: 31, text: '1998' })), env)
    ).json();
    assert.equal(good.edit, 'applied');
    assert.equal(JSON.parse((await getDraft(env.DB, draftId)).metadata_json).fields.year.value, 1998);
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 73, data: `sonora:${draftId}:edit_field:year` })),
      env
    );
    const cleared = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 74, messageId: 32, text: '' })), env)
    ).json();
    assert.equal(cleared.edit, 'applied');
    assert.equal(JSON.parse((await getDraft(env.DB, draftId)).metadata_json).fields.year, undefined);
  } finally {
    stub.restore();
  }
});

test('validateEdit rejects control characters and over-long values', () => {
  assert.equal(validateEdit('title', 'a\u0007b').ok, false);
  assert.equal(validateEdit('genre', 'x'.repeat(81)).ok, false);
  assert.equal(validateEdit('genre', 'Rock').value, 'Rock');
  assert.equal(validateEdit('title', 'x'.repeat(201)).ok, false);
  assert.equal(validateEdit('year', '1800').ok, false);
  assert.equal(validateEdit('year', '').value, null);
  assert.equal(validateEdit('nope', 'x').ok, false);
});

test('callback data parser rejects forged and malformed data', () => {
  const id = crypto.randomUUID();
  assert.deepEqual(parseCallbackData(`sonora:${id}:approve`), { draftId: id, action: 'approve', field: null });
  assert.deepEqual(parseCallbackData(`sonora:${id}:edit_field:year`), { draftId: id, action: 'edit_field', field: 'year' });
  assert.equal(parseCallbackData(`sonora:${id}:edit_field:secret`), null);
  assert.equal(parseCallbackData(`sonora:${id}:approve:extra`), null);
  assert.equal(parseCallbackData(`sonora:${id}:explode`), null);
  assert.equal(parseCallbackData('evil:approve'), null);
  assert.equal(parseCallbackData(null), null);
});

test('oversized DM file fails the draft honestly and downloads nothing', async () => {
  const env = ownerEnv();
  const store = new Map();
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }), dropboxStore: store });
  try {
    const body = await (
      await worker.fetch(webhookRequest(dmAudioUpdate({ fileSize: 25 * 1024 * 1024 })), env)
    ).json();
    assert.equal(body.rejected, 'file_too_large');
    assert.equal(env.IMPORT_QUEUE.sent.length, 0, 'no job for a file Telegram cannot deliver');
    const draft = await getDraft(env.DB, body.draftId);
    assert.equal(draft.status, 'failed');
    assert.equal(draft.failure_reason, 'file_too_large');
    assert.equal(sentMessages(stub, '/file/bot').length, 0, 'the file must not be downloaded');
    assert.equal(sentMessages(stub, '/getFile').length, 0, 'getFile must not even be called for an oversized file');
    const replies = botTexts(stub, '/sendMessage');
    assert.ok(replies.some((t) => t.includes('20 MB')));
    assert.ok(replies.every((t) => !t.includes('/admin/') && !t.toLowerCase().includes('direct upload')), 'the refusal must not mention any admin/direct-upload path');
    assert.ok(replies.some((t) => t.includes('cannot deliver')), 'the Telegram limit itself must stay honest');
  } finally {
    stub.restore();
  }
});

test('short audio is accepted: no minimum-duration rejection in processing', async () => {
  const { stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 30 }),
    updateOverrides: { duration: 30 },
  });
  try {
    assert.equal(draft.status, 'awaiting_review');
    assert.equal(draft.failure_reason, null);
    const previews = botTexts(stub, '/sendMessage').filter((t) => t.includes('Draft preview'));
    assert.equal(previews.length, 1);
    assert.match(previews[0], /Duration: 0:30/);
  } finally {
    stub.restore();
  }
});

test('forged callback and wrong-owner callback change nothing', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    // Unknown draft id.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 80, data: `sonora:${crypto.randomUUID()}:approve` })),
      env
    );
    // Another allowlisted owner, but not this draft's owner.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 81, fromId: OTHER_OWNER, data: `sonora:${draft.id}:approve` })),
      env
    );
    // A user who is not on the allowlist at all.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 82, fromId: 424242, data: `sonora:${draft.id}:discard` })),
      env
    );
    assert.equal((await getDraft(env.DB, draft.id)).status, 'awaiting_review');
    const answers = sentMessages(stub, '/answerCallbackQuery');
    assert.equal(answers.length, 3);
    assert.ok(answers.every((r) => r.body.text === 'Not available.'));
    assert.equal((await env.DB.prepare("SELECT status FROM tracks WHERE id = ?").bind(draft.id).first()).status, 'processing');
  } finally {
    stub.restore();
  }
});

test('callback with a wrong webhook secret is rejected before any handling', async () => {
  const { env, stub, draft } = await driveToReview({ bytes: makeMp3({ seconds: 200 }) });
  try {
    const res = await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 90, data: `sonora:${draft.id}:approve` }), 'wrong-secret'),
      env
    );
    assert.equal(res.status, 401);
    assert.equal(sentMessages(stub, '/answerCallbackQuery').length, 0);
    assert.equal((await getDraft(env.DB, draft.id)).status, 'awaiting_review');
  } finally {
    stub.restore();
  }
});

test('approve publishes a ready track and replaces its text preview with one confirmation', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora' } }),
  });
  try {
    const draftId = draft.id;
    const res = await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 100, data: `sonora:${draftId}:approve` })),
      env
    );
    assert.equal(res.status, 200);
    assert.equal((await getDraft(env.DB, draftId)).status, 'published');
    const track = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(draftId).first();
    assert.equal(track.status, 'ready');
    assert.equal(track.title, 'Night Signal');
    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.equal(manifest.tracks.length, 1);
    assert.equal(manifest.tracks[0].id, draftId);
    assert.equal(manifest.tracks[0].title, 'Night Signal');

    const confirmations = sentMessages(stub, '/editMessageText').filter((r) => r.body?.text === '✅ Published successfully.');
    assert.equal(confirmations.length, 1);
    assert.deepEqual(confirmations[0].body.reply_markup, { inline_keyboard: [] });
    assert.equal(botTexts(stub, '/sendMessage').filter((t) => t === '✅ Published successfully.').length, 0);
    assert.equal(sentMessages(stub, '/deleteMessage').length, 0);

    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 101, data: `sonora:${draftId}:approve` })), env);
    const answers = sentMessages(stub, '/answerCallbackQuery').map((r) => r.body.text);
    assert.ok(answers.includes('Already published.'));
    assert.equal(
      sentMessages(stub, '/editMessageText').filter((r) => r.body?.text === '✅ Published successfully.').length,
      2
    );
    assert.equal(botTexts(stub, '/sendMessage').filter((t) => t === '✅ Published successfully.').length, 0);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM tracks WHERE status='ready'").first()).n, 1);
    const manifest2 = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.equal(manifest2.tracks.length, 1);
  } finally {
    stub.restore();
  }
});

test('approve replaces a photo preview caption with the short success confirmation', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora', cover: makeJpeg() } }),
  });
  try {
    const draftId = draft.id;
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 102, data: `sonora:${draftId}:approve`, hasPhoto: true })),
      env
    );
    assert.equal((await getDraft(env.DB, draftId)).status, 'published');
    const edits = sentMessages(stub, '/editMessageCaption');
    assert.equal(edits.length, 1);
    assert.equal(edits[0].body.caption, '✅ Published successfully.');
    assert.deepEqual(edits[0].body.reply_markup, { inline_keyboard: [] });
    assert.equal(botTexts(stub, '/sendMessage').filter((t) => t === '✅ Published successfully.').length, 0);
    assert.equal(sentMessages(stub, '/deleteMessage').length, 0);

    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 103, data: `sonora:${draftId}:approve`, hasPhoto: true })),
      env
    );
    assert.equal(sentMessages(stub, '/editMessageCaption').length, 2);
    assert.equal(botTexts(stub, '/sendMessage').filter((t) => t === '✅ Published successfully.').length, 0);
  } finally {
    stub.restore();
  }
});

test('a failed photo-caption edit keeps the preview, removes its buttons, and sends one success notice', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'Night Signal', artist: 'Aurora', cover: makeJpeg() } }),
    telegramFailCaption: true,
  });
  try {
    const draftId = draft.id;
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 104, data: `sonora:${draftId}:approve`, hasPhoto: true })),
      env
    );
    assert.equal((await getDraft(env.DB, draftId)).status, 'published');
    assert.equal(sentMessages(stub, '/editMessageCaption').length, 1);
    assert.equal(sentMessages(stub, '/editMessageReplyMarkup').length, 1);
    assert.equal(sentMessages(stub, '/deleteMessage').length, 0);
    assert.equal(botTexts(stub, '/sendMessage').filter((t) => t === '✅ Published successfully.').length, 1);
  } finally {
    stub.restore();
  }
});

test('approve is blocked while title or artist is missing', async () => {
  const { env, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200 }),
    updateOverrides: { filename: 'lonely-track.mp3', title: null, performer: null },
  });
  try {
    const draftId = draft.id;
    assert.equal(draft.status, 'awaiting_review');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 110, data: `sonora:${draftId}:approve` })), env);
    const answers = sentMessages(stub, '/answerCallbackQuery').map((r) => r.body.text);
    assert.ok(answers.includes('Publishing…'), 'the callback is answered before publishing work');
    const notices = botTexts(stub, '/sendMessage');
    assert.ok(notices.some((t) => t.includes('artist')), 'the owner must be told what is missing');
    assert.ok(!notices.includes('✅ Published successfully.'), 'a blocked publish never claims success');
    assert.equal(sentMessages(stub, '/deleteMessage').length, 0, 'a blocked preview remains available for editing');
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
    assert.equal((await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(draftId).first()).status, 'processing');
    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.deepEqual(manifest.tracks, []);
  } finally {
    stub.restore();
  }
});

test('discard deletes the Dropbox objects and hides the draft, idempotently', async () => {
  const { env, store, stub, draft } = await driveToReview({
    bytes: makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } }),
  });
  try {
    const draftId = draft.id;
    assert.equal(store.size, 2);
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 120, data: `sonora:${draftId}:discard` })), env);
    assert.equal((await getDraft(env.DB, draftId)).status, 'discarded');
    assert.equal(store.size, 0, 'audio and cover must be deleted from Dropbox');
    assert.equal((await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(draftId).first()).status, 'deleted');
    const manifest = await (await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env)).json();
    assert.deepEqual(manifest.tracks, []);
    // Second discard is a no-op "already done".
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 121, data: `sonora:${draftId}:discard` })), env);
    assert.ok(
      sentMessages(stub, '/answerCallbackQuery').some((r) => r.body.text === 'Already discarded.')
    );
  } finally {
    stub.restore();
  }
});

test('a failed download retries boundedly and then succeeds', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A' } });
  const failing = stubExternal({ telegramBytes: bytes, telegramFailDownload: true, dropboxStore: store });
  let draftId;
  try {
    const body = await (await worker.fetch(webhookRequest(dmAudioUpdate()), env)).json();
    draftId = body.draftId;
    const calls = await runQueue(env, { jobId: body.jobId, draftId });
    assert.equal(calls.retried, 1, 'a transient failure must retry through the queue');
    const failed = await getDraft(env.DB, draftId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts, 1);
  } finally {
    failing.restore();
  }
  const working = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    const jobId2 = await enqueueJob(env.DB, { type: 'import', trackId: null, payload: { draft_id: draftId, ext: 'mp3' } });
    const calls = await runQueue(env, { jobId: jobId2, draftId });
    assert.equal(calls.acked, 1);
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
    assert.ok(store.has(`/SONORA/audio/${draftId}/original.mp3`));
  } finally {
    working.restore();
  }
});

test('non-audio DM from an owner gets help and creates nothing', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const body = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 130, messageId: 40, text: 'hello' })), env)
    ).json();
    assert.equal(body.help, true);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
    assert.ok(botTexts(stub, '/sendMessage').some((t) => t.includes('Send an audio file')));
  } finally {
    stub.restore();
  }
});

test('voice messages and non-audio documents are not drafts', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const voice = await (
      await worker.fetch(
        webhookRequest({
          update_id: 140,
          message: {
            message_id: 41,
            from: { id: OWNER },
            chat: { id: OWNER, type: 'private' },
            voice: { file_id: 'v1', file_unique_id: 'vu1', duration: 12, file_size: 1000 },
          },
        }),
        env
      )
    ).json();
    assert.equal(voice.help, true);
    const pdf = await (
      await worker.fetch(
        webhookRequest({
          update_id: 141,
          message: {
            message_id: 42,
            from: { id: OWNER },
            chat: { id: OWNER, type: 'private' },
            document: { file_id: 'd1', file_unique_id: 'du1', file_size: 1000, mime_type: 'application/pdf', file_name: 'notes.pdf' },
          },
        }),
        env
      )
    ).json();
    assert.equal(pdf.help, true);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
  } finally {
    stub.restore();
  }
});
