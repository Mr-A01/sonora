/**
 * Inline navigation, Add Music, Settings, SQL pagination, and callback
 * hardening for the Telegram UX overhaul. All provider calls stubbed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { enqueueJob } from '../src/db/jobs.js';
import { DEFAULT_METADATA_MODEL } from '../src/services/ai.js';
import {
  mainMenuKeyboard,
  ADD_MUSIC_TEXT,
  parseQueueCallback,
  queueCallback,
  renderSettingsText,
} from '../src/services/menus.js';
import { previewKeyboard, buildPreviewText } from '../src/services/drafts.js';

const OWNER = 777001;
const OTHER = 888002;
const SECRET = 'secret-token-abcdefghijklmnop';

function ownerEnv(overrides = {}) {
  return fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER},${OTHER}`, DROPBOX_APP_KEY: 'app-key', ...overrides });
}

function webhookRequest(update, secret = SECRET) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  });
}

function dmTextUpdate({ updateId, messageId, chatId = OWNER, fromId = OWNER, text }) {
  return {
    update_id: updateId,
    message: { message_id: messageId, from: { id: fromId }, chat: { id: chatId, type: 'private' }, text },
  };
}

function dmAudioUpdate({ updateId = 1, messageId = 10, chatId = OWNER, fromId = OWNER, filename = 'Aurora - Night Signal.mp3', title = 'Night Signal', performer = 'Aurora', fileSize = 1024 * 1024 } = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      from: { id: fromId },
      chat: { id: chatId, type: 'private' },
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

function callbackUpdate({ updateId, fromId = OWNER, data, chatId = OWNER, messageId = 4242, chatType = 'private', withMessage = true }) {
  const cq = { id: `cq-${updateId}`, from: { id: fromId }, data };
  if (withMessage) cq.message = { message_id: messageId, chat: { id: chatId, type: chatType } };
  return { update_id: updateId, callback_query: cq };
}

function botSends(stub) {
  return stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body);
}
function botEdits(stub) {
  return stub.requests.filter((r) => r.url.includes('/editMessageText')).map((r) => r.body);
}
function answers(stub) {
  return stub.requests.filter((r) => r.url.includes('/answerCallbackQuery')).map((r) => r.body);
}

async function runQueue(env, body) {
  const calls = { acked: 0, retried: 0 };
  await worker.queue(
    { messages: [{ body, ack() { calls.acked++; }, retry() { calls.retried++; } }] },
    env
  );
  return calls;
}

async function seedReadyTrack(env, { title = 'Song', readyAt = new Date().toISOString() } = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, ready_at) VALUES (?, ?, 'Artist', 'ready', 200, ?)`
  ).bind(id, title, readyAt).run();
  return id;
}

async function seedDraft(env, { status = 'awaiting_review', ownerSequence = 1, messageId = 90, failureReason = null } = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key, owner_sequence, failure_reason)
     VALUES (?, ?, 'file-1', ?, ?, 'telegram_dm', ?, ?, ?, ?, ?)`
  )
    .bind(id, String(OWNER), String(OWNER), messageId, status, JSON.stringify({ fields: {}, filename: 'draft.mp3', ext: 'mp3', duration_seconds: 200, file_size_bytes: 12345 }), `upd-${id}`, ownerSequence, failureReason)
    .run();
  await env.DB.prepare(`INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status) VALUES (?, ?, ?, 'processing')`)
    .bind(id, String(OWNER), messageId)
    .run();
  return id;
}

// --- Callback hardening ---

test('group-chat callbacks and inline callbacks (no message) get only a generic answer and change nothing', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const draftId = await seedDraft(env);
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, data: `sonora:${draftId}:approve`, chatType: 'group', chatId: -2002 })),
      env
    );
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 2, data: `sonora:${draftId}:approve`, withMessage: false })),
      env
    );
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 3, data: queueCallback('nav_library', 'nav', 0), chatType: 'supergroup', chatId: -3003 })),
      env
    );
    assert.equal(answers(stub).length, 3);
    assert.ok(answers(stub).every((a) => a.text === 'Not available.'));
    assert.equal(botEdits(stub).length, 0, 'no message may be edited from a group/inline callback');
    assert.equal(botSends(stub).length, 0, 'no message may be sent from a group/inline callback');
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
  } finally {
    stub.restore();
  }
});

test('unauthorized nav callbacks change nothing and are answered generically', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'Secret Song' });
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, fromId: 424242, data: queueCallback('nav_library', 'nav', 0) })),
      env
    );
    assert.equal(answers(stub).length, 1);
    assert.equal(answers(stub)[0].text, 'Not available.');
    assert.equal(botEdits(stub).length, 0);
    assert.equal(botSends(stub).length, 0);
  } finally {
    stub.restore();
  }
});

test('malformed nav callback data is rejected strictly', () => {
  assert.equal(parseQueueCallback('sonoraq:nav_home:nav'), null);
  assert.equal(parseQueueCallback('sonoraq:nav_home:nav:-1'), null);
  assert.equal(parseQueueCallback('sonoraq:nav_home:nav:1:extra'), null);
  assert.equal(parseQueueCallback('sonoraq:nav_home:other:0'), null);
  assert.equal(parseQueueCallback('sonoraq:settings_refresh:nav:0')?.action, 'settings_refresh');
});

// --- Inline navigation ---

test('nav actions edit the existing message instead of sending new ones', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'Nav Song' });
    const draftId = await seedDraft(env, { ownerSequence: 1, messageId: 91 });
    for (const [updateId, data, pattern] of [
      [1, queueCallback('nav_library', 'nav', 0), /Nav Song/],
      [2, queueCallback('nav_queue', 'nav', 0), /Import queue/],
      [3, queueCallback('nav_help', 'nav', 0), /20 MB/],
      [4, queueCallback('nav_home', 'nav', 0), /Main menu/],
    ]) {
      await worker.fetch(webhookRequest(callbackUpdate({ updateId, data })), env);
      const edit = botEdits(stub).at(-1);
      assert.match(edit.text, pattern, data);
      assert.ok(edit.reply_markup.inline_keyboard.flat().some((b) => b.text === '◀️ Back' || b.text === '❓ Help' || b.text === '🎵 Music Library'), 'nav views carry navigation buttons');
    }
    assert.equal(botSends(stub).length, 0, 'navigation must edit, not send');
    assert.equal(answers(stub).length, 4, 'every nav callback is answered');
    void draftId;
  } finally {
    stub.restore();
  }
});

test('Back buttons return to the previous view via message edit', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const trackId = await seedReadyTrack(env, { title: 'Back Song' });
    // Library -> details -> Back -> library page again, all edits.
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('nav_library', 'nav', 0) })), env);
    const listEdit = botEdits(stub).at(-1);
    const detailsBtn = listEdit.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('sonoraq:lib_details'));
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: detailsBtn.callback_data })), env);
    const detailsEdit = botEdits(stub).at(-1);
    assert.match(detailsEdit.text, /Back Song/);
    const backBtn = detailsEdit.reply_markup.inline_keyboard.flat().find((b) => b.text === 'Back');
    assert.ok(backBtn);
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 3, data: backBtn.callback_data })), env);
    assert.match(botEdits(stub).at(-1).text, /Library/);
    assert.equal(botSends(stub).length, 0);
    void trackId;
  } finally {
    stub.restore();
  }
});

// --- Add Music ---

test('Add Music opens instructions with Back; direct audio without opening it still creates a draft', async () => {
  const env = ownerEnv();
  const stub = stubExternal({ telegramBytes: makeMp3({ seconds: 200 }) });
  try {
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('nav_add_music', 'nav', 0) })), env);
    const edit = botEdits(stub).at(-1);
    assert.equal(edit.text, ADD_MUSIC_TEXT);
    assert.match(edit.text, /MP3/);
    assert.match(edit.text, /20 MB/);
    assert.match(edit.text, /Private chat only/);
    assert.ok(edit.reply_markup.inline_keyboard.flat().some((b) => b.text === '◀️ Back'));
    // Back returns to the main menu via edit.
    const back = edit.reply_markup.inline_keyboard.flat().find((b) => b.text === '◀️ Back');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: back.callback_data })), env);
    assert.deepEqual(botEdits(stub).at(-1).reply_markup, mainMenuKeyboard());
    // The typed label opens the same instructions as a new message.
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 3, messageId: 5, text: '📥 Add Music' })), env);
    assert.match(botSends(stub).at(-1).text, /Add music/);
    // Direct audio with no Add Music screen open: still a draft, no
    // intent state required (stateless by design).
    const body = await (await worker.fetch(webhookRequest(dmAudioUpdate({ updateId: 4, messageId: 11 })), env)).json();
    assert.ok(body.jobId && body.draftId);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_edits').first()).n, 0, 'no intent state is recorded');
  } finally {
    stub.restore();
  }
});

test('unsupported media (image document, voice, PDF) is rejected and creates nothing', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const updates = [
      {
        update_id: 1,
        message: { message_id: 41, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, voice: { file_id: 'v1', file_unique_id: 'vu1', duration: 12, file_size: 1000 } },
      },
      {
        update_id: 2,
        message: { message_id: 42, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, document: { file_id: 'd1', file_unique_id: 'du1', file_size: 1000, mime_type: 'image/png', file_name: 'cover.png' } },
      },
      {
        update_id: 3,
        message: { message_id: 43, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, document: { file_id: 'd2', file_unique_id: 'du2', file_size: 1000, mime_type: 'application/pdf', file_name: 'notes.pdf' } },
      },
    ];
    for (const update of updates) {
      const body = await (await worker.fetch(webhookRequest(update), env)).json();
      assert.equal(body.help, true);
    }
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
    assert.equal(env.IMPORT_QUEUE.sent.length, 0);
  } finally {
    stub.restore();
  }
});

// --- Library SQL pagination + drafts filter ---

test('library pagination is SQL-level and out-of-range pages clamp to the last page', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    for (let i = 1; i <= 7; i++) {
      await seedReadyTrack(env, { title: `Song ${i}`, readyAt: new Date(Date.now() + i * 1000).toISOString() });
    }
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library' })), env);
    assert.match(botSends(stub).at(-1).text, /Page 1 of 2/);
    // Jump far beyond the end: the view clamps to the last page.
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: queueCallback('lib_page', 'library', 99) })), env);
    const clamped = botEdits(stub).at(-1);
    assert.match(clamped.text, /Page 2 of 2/);
    assert.match(clamped.text, /Song 2/);
    assert.doesNotMatch(clamped.text, /Song 7/);
    // Page 0 again via Prev.
    const prev = clamped.reply_markup.inline_keyboard.flat().find((b) => b.text === '‹ Prev');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 3, data: prev.callback_data })), env);
    assert.match(botEdits(stub).at(-1).text, /Page 1 of 2/);
  } finally {
    stub.restore();
  }
});

test('library Published/Drafts filter lists drafts with Review/Retry and sanitized failure reasons', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'Published Song' });
    const failedId = await seedDraft(env, {
      status: 'failed',
      ownerSequence: 1,
      messageId: 95,
      failureReason: 'Dropbox upload failed: boom\nsecond line' + 'x'.repeat(200),
    });
    await seedDraft(env, { status: 'awaiting_review', ownerSequence: 2, messageId: 96 });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library' })), env);
    const list = botSends(stub).at(-1);
    const draftsBtn = list.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === queueCallback('lib_filter', 'drafts', 0));
    assert.ok(draftsBtn, 'a Drafts filter button must exist');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: draftsBtn.callback_data })), env);
    const draftsView = botEdits(stub).at(-1);
    assert.match(draftsView.text, /Library — Drafts/);
    assert.match(draftsView.text, /Failed/);
    assert.match(draftsView.text, /Ready for review/);
    assert.match(draftsView.text, /Dropbox upload failed: boom/);
    assert.doesNotMatch(draftsView.text, /\nsecond line/, 'failure reasons are single-line');
    assert.ok(draftsView.text.length < 600, 'the failure reason is truncated');
    const buttons = draftsView.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.callback_data?.includes('queue_review')), 'awaiting drafts offer Review');
    assert.ok(buttons.some((b) => b.callback_data?.includes('queue_retry')), 'failed drafts offer Retry');
    assert.ok(buttons.some((b) => b.text === '✓ Drafts'), 'the active filter is marked');
    // Switch back to Published.
    const publishedBtn = buttons.find((b) => b.callback_data === queueCallback('lib_filter', 'published', 0));
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 3, data: publishedBtn.callback_data })), env);
    assert.match(botEdits(stub).at(-1).text, /Published Song/);
    void failedId;
  } finally {
    stub.restore();
  }
});

test('queue shows failed drafts distinctly with a truncated sanitized reason and retryable marking', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedDraft(env, { status: 'failed', ownerSequence: 1, messageId: 97, failureReason: 'boom' });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/queue' })), env);
    const text = botSends(stub).at(-1).text;
    assert.match(text, /Failed — boom/);
    const buttons = botSends(stub).at(-1).reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.text.startsWith('Retry')), 'failed drafts are clearly retryable');
    assert.ok(buttons.some((b) => b.text === '◀️ Back'), 'the queue offers Back to the menu');
  } finally {
    stub.restore();
  }
});

// --- Settings ---

test('Settings shows only true live state: no ids, real model, real Dropbox health, queue binding, Dropbox-only storage', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB, { label: 'Main' });
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('nav_settings', 'nav', 0) })), env);
    const edit = botEdits(stub).at(-1);
    assert.match(edit.text, /^Settings/);
    assert.match(edit.text, /Owner allowlist: configured/);
    assert.doesNotMatch(edit.text, /777001|888002/, 'owner ids are never shown');
    assert.match(edit.text, /Dropbox: 1\/1 accounts healthy/);
    assert.match(edit.text, /Main: healthy/);
    assert.match(edit.text, new RegExp(`AI model \\(metadata cleanup only\\): ${DEFAULT_METADATA_MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(edit.text, /Import queue: bound/);
    assert.match(edit.text, /Storage: Dropbox-only/);
    assert.doesNotMatch(edit.text, /dbx-test-token|test-bot-token/);
    const buttons = edit.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.text.startsWith('Verify:')), 'Verify shortcut is wired');
    assert.ok(buttons.some((b) => b.text.startsWith('Disconnect:')), 'Disconnect shortcut is wired');
    assert.ok(buttons.some((b) => b.text === '🔄 Re-check status'), 'Re-check is wired');
    assert.ok(buttons.some((b) => b.text === '◀️ Back'), 'Back is wired');
    // Re-check re-runs the report and re-renders in place.
    const refresh = buttons.find((b) => b.text === '🔄 Re-check status');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: refresh.callback_data })), env);
    assert.match(botEdits(stub).at(-1).text, /^Settings/);
    // Back returns to the main menu.
    const back = botEdits(stub).at(-1).reply_markup.inline_keyboard.flat().find((b) => b.text === '◀️ Back');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 3, data: back.callback_data })), env);
    assert.deepEqual(botEdits(stub).at(-1).reply_markup, mainMenuKeyboard());
  } finally {
    stub.restore();
  }
});

test('Settings with no Dropbox accounts says so honestly and still offers Dropbox + Back', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('nav_settings', 'nav', 0) })), env);
    const edit = botEdits(stub).at(-1);
    assert.match(edit.text, /Dropbox: 0\/0 accounts healthy/);
    assert.match(edit.text, /No Dropbox accounts connected/);
    assert.ok(edit.reply_markup.inline_keyboard.flat().some((b) => b.text === '☁️ Dropbox'));
  } finally {
    stub.restore();
  }
});

test('renderSettingsText never shows ids and handles an unavailable report', () => {
  const text = renderSettingsText({ owner_configured: false, checks: [] });
  assert.match(text, /Owner allowlist: not configured/);
  assert.match(text, /Dropbox: unavailable/);
  assert.match(text, /Storage: Dropbox-only/);
  assert.match(text, /Import queue: unavailable/);
});

// --- Multiple simultaneous imports stay isolated per draft ---

test('two simultaneous audio imports keep isolated per-draft state and previews', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'T', artist: 'A', cover: makeJpeg() } });
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    const first = await (await worker.fetch(webhookRequest(dmAudioUpdate({ updateId: 1, messageId: 20, filename: 'One - First.mp3', title: 'First', performer: 'One' })), env)).json();
    const second = await (await worker.fetch(webhookRequest(dmAudioUpdate({ updateId: 2, messageId: 21, filename: 'Two - Second.mp3', title: 'Second', performer: 'Two' })), env)).json();
    assert.notEqual(first.draftId, second.draftId);
    await runQueue(env, { jobId: first.jobId, draftId: first.draftId });
    await runQueue(env, { jobId: second.jobId, draftId: second.draftId });
    const d1 = await getDraft(env.DB, first.draftId);
    const d2 = await getDraft(env.DB, second.draftId);
    assert.equal(d1.status, 'awaiting_review');
    assert.equal(d2.status, 'awaiting_review');
    const m1 = JSON.parse(d1.metadata_json);
    const m2 = JSON.parse(d2.metadata_json);
    assert.equal(m1.filename, 'One - First.mp3');
    assert.equal(m2.filename, 'Two - Second.mp3');
    assert.notEqual(m1.filename, m2.filename);
    assert.ok(m1.status_message_id, 'each draft tracks its own status message');
    assert.ok(m2.status_message_id, 'each draft tracks its own status message');
    assert.ok(store.has(`/SONORA/audio/${first.draftId}/original.mp3`));
    assert.ok(store.has(`/SONORA/audio/${second.draftId}/original.mp3`));
    const previews = stub.requests.filter((r) =>
      (r.url.includes('/sendMessage') || r.url.includes('/sendPhoto')) && (r.body?.text || '').includes('Draft preview')
    );
    assert.equal(previews.length, 2, 'one preview per draft');
  } finally {
    stub.restore();
  }
});

// --- Retry + recovery ---

test('a failed draft recovers through Retry and reaches review', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const bytes = makeMp3({ seconds: 200, id3: { title: 'Recovered', artist: 'Aurora' } });
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    const draftId = await seedDraft(env, { status: 'failed', ownerSequence: 1, messageId: 98, failureReason: 'boom' });
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('queue_retry', draftId, 0) })),
      env
    );
    assert.equal((await getDraft(env.DB, draftId)).status, 'received');
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE payload LIKE ?").bind(`%${draftId}%`).first();
    assert.ok(job);
    await runQueue(env, { jobId: job.id, draftId });
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
  } finally {
    stub.restore();
  }
});

test('previewKeyboard for a failed draft offers Retry/Discard only, never Publish', () => {
  const id = crypto.randomUUID();
  const failed = previewKeyboard(id, { status: 'failed' });
  const callbacks = failed.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(callbacks.includes(`sonora:${id}:retry`));
  assert.ok(callbacks.includes(`sonora:${id}:discard`));
  assert.ok(!callbacks.some((d) => d?.includes(':approve')), 'no Publish on a failed draft');
  assert.ok(!callbacks.some((d) => d?.includes(':edit_meta')), 'no Edit on a failed draft');
});

test('buildPreviewText sanitizes a failure reason to one truncated line', () => {
  const text = buildPreviewText(
    { status: 'failed', failure_reason: 'first\nsecond\r\n' + 'x'.repeat(300), metadata_json: '{}' },
    { heading: 'Draft preview', footer: '' }
  );
  const failureLines = text.split('\n').filter((l) => l.startsWith('Failure:'));
  assert.equal(failureLines.length, 1, 'the failure reason occupies exactly one line');
  const failureLine = failureLines[0];
  assert.ok(failureLine.length <= 'Failure: '.length + 120);
  assert.doesNotMatch(failureLine, /[\r\n]/);
  assert.match(failureLine, /Failure: first second/);
});
