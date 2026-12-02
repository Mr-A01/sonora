/**
 * Telegram-only UI: persistent menu, commands, library/queue browsing,
 * published-track editing, Dropbox management, status/errors. All
 * provider calls are stubbed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { enqueueJob } from '../src/db/jobs.js';
import {
  MAIN_MENU,
  mainMenuKeyboard,
  REMOVE_KEYBOARD,
  parseCommand,
  paginate,
  parseQueueCallback,
  queueCallback,
  renderStatusText,
} from '../src/services/menus.js';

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

function dmAudioUpdate({ updateId = 1, messageId = 10, chatId = OWNER, fromId = OWNER } = {}) {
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
        file_size: 1024 * 1024,
        mime_type: 'audio/mpeg',
        file_name: 'Aurora - Night Signal.mp3',
        title: 'Night Signal',
        performer: 'Aurora',
      },
    },
  };
}

function callbackUpdate({ updateId, fromId = OWNER, data, chatId = OWNER, messageId = 4242 }) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: fromId },
      message: { message_id: messageId, chat: { id: chatId, type: 'private' } },
      data,
    },
  };
}

function botTexts(stub) {
  return stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body?.text || '');
}
function botSends(stub) {
  return stub.requests.filter((r) => r.url.includes('/sendMessage')).map((r) => r.body);
}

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

async function seedReadyTrack(env, { title = 'Song', artist = 'Artist', readyAt = new Date().toISOString() } = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, ready_at) VALUES (?, ?, ?, 'ready', 200, ?)`
  )
    .bind(id, title, artist, readyAt)
    .run();
  return id;
}

async function seedDraft(env, { status = 'awaiting_review', ownerSequence = 1, messageId = 90 } = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO drafts (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id, source, status, metadata_json, idempotency_key, owner_sequence)
     VALUES (?, ?, 'file-1', ?, ?, 'telegram_dm', ?, ?, ?, ?)`
  )
    .bind(id, String(OWNER), String(OWNER), messageId, status, JSON.stringify({ fields: {}, filename: 'draft.mp3', ext: 'mp3' }), `upd-${id}`, ownerSequence)
    .run();
  await env.DB.prepare(`INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status) VALUES (?, ?, ?, 'processing')`)
    .bind(id, String(OWNER), messageId)
    .run();
  return id;
}

// --- Menu / command parsing (pure) ---

test('main menu is an inline keyboard with the seven specified buttons (Library, Add Music, Queue, Dropbox, Status, Settings, Help)', () => {
  assert.deepEqual(
    mainMenuKeyboard().inline_keyboard.map((row) => row.map((b) => b.text)),
    [
      ['🎵 Music Library', '📥 Add Music'],
      ['⏳ Import Queue', '☁️ Dropbox'],
      ['📊 Status', '⚙️ Settings'],
      ['❓ Help'],
    ]
  );
  assert.deepEqual(MAIN_MENU, mainMenuKeyboard(), 'MAIN_MENU is the inline menu markup');
  assert.deepEqual(REMOVE_KEYBOARD, { remove_keyboard: true });
  // Every button is a nav callback in the sonoraq namespace.
  for (const button of mainMenuKeyboard().inline_keyboard.flat()) {
    assert.ok(parseQueueCallback(button.callback_data), button.text);
    assert.equal(parseQueueCallback(button.callback_data).id, 'nav');
  }
});

test('reply-keyboard labels map to commands; unknown text maps to nothing', () => {
  assert.deepEqual(parseCommand('🎵 Library'), { command: '/library', arg: '' });
  assert.deepEqual(parseCommand('📥 Import Queue'), { command: '/queue', arg: '' });
  assert.deepEqual(parseCommand('☁️ Dropbox'), { command: '/dropbox', arg: '' });
  assert.deepEqual(parseCommand('📊 Status'), { command: '/status', arg: '' });
  assert.deepEqual(parseCommand('❓ Help'), { command: '/help', arg: '' });
  // The new inline labels map the same way when typed or pasted.
  assert.deepEqual(parseCommand('🎵 Music Library'), { command: '/library', arg: '' });
  assert.deepEqual(parseCommand('⏳ Import Queue'), { command: '/queue', arg: '' });
  // Add Music / Settings are nav-only views with no slash command.
  assert.equal(parseCommand('📥 Add Music'), null);
  assert.equal(parseCommand('⚙️ Settings'), null);
  assert.deepEqual(parseCommand('/library Aurora'), { command: '/library', arg: 'Aurora' });
  assert.deepEqual(parseCommand('/STATUS'), { command: '/status', arg: '' });
  assert.equal(parseCommand('hello'), null);
  assert.equal(parseCommand('/unknown'), null);
  assert.equal(parseCommand(''), null);
});

test('pagination clamps pages and slices correctly', () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(paginate(items, 0, 5), { pageItems: [1, 2, 3, 4, 5], page: 0, totalPages: 2, total: 7 });
  assert.deepEqual(paginate(items, 1, 5), { pageItems: [6, 7], page: 1, totalPages: 2, total: 7 });
  assert.deepEqual(paginate(items, 99, 5).page, 1, 'overshoot clamps to the last page');
  assert.deepEqual(paginate(items, -3, 5).page, 0, 'negative clamps to the first page');
  assert.deepEqual(paginate([], 0, 5), { pageItems: [], page: 0, totalPages: 1, total: 0 });
});

test('queue callback namespace parses strictly', () => {
  assert.deepEqual(parseQueueCallback('sonoraq:lib_page:library:1'), { action: 'lib_page', id: 'library', page: 1 });
  assert.deepEqual(parseQueueCallback('sonoraq:dbx_verify:abc:0'), { action: 'dbx_verify', id: 'abc', page: 0 });
  assert.equal(parseQueueCallback('sonoraq:explode:abc:0'), null);
  assert.equal(parseQueueCallback('sonoraq:lib_page:library:-1'), null);
  assert.equal(parseQueueCallback('sonoraq:lib_page:library'), null);
  assert.equal(parseQueueCallback('sonora:abc:approve'), null);
  assert.deepEqual(parseQueueCallback(queueCallback('queue_retry', 'd1', 2)), { action: 'queue_retry', id: 'd1', page: 2 });
  // Nav actions accept only the literal id 'nav'; lib_filter only the
  // two filter values; lib_page only library/drafts.
  assert.deepEqual(parseQueueCallback('sonoraq:nav_home:nav:0'), { action: 'nav_home', id: 'nav', page: 0 });
  assert.equal(parseQueueCallback('sonoraq:nav_home:library:0'), null);
  assert.equal(parseQueueCallback('sonoraq:nav_settings:nav:0')?.action, 'nav_settings');
  assert.deepEqual(parseQueueCallback('sonoraq:lib_filter:drafts:0'), { action: 'lib_filter', id: 'drafts', page: 0 });
  assert.equal(parseQueueCallback('sonoraq:lib_filter:evil:0'), null);
  assert.equal(parseQueueCallback('sonoraq:lib_page:queue:0'), null);
});

// --- Commands over the webhook ---

test('/start sends the welcome (with remove_keyboard) plus the inline menu; /help and unknown text send plain help', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/start' })), env);
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 2, messageId: 2, text: '/help' })), env);
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 3, messageId: 3, text: 'random words' })), env);
    const sends = botSends(stub);
    assert.equal(sends.length, 4, '/start sends two messages, /help and unknown text one each');
    assert.match(sends[0].text, /Welcome/);
    assert.deepEqual(sends[0].reply_markup, REMOVE_KEYBOARD, 'the welcome removes the stale reply keyboard');
    assert.match(sends[1].text, /Main menu/);
    assert.deepEqual(sends[1].reply_markup, mainMenuKeyboard(), 'the second /start message carries the inline menu');
    assert.match(sends[2].text, /20 MB/);
    assert.equal(sends[2].reply_markup, undefined, '/help carries no menu markup');
    assert.match(sends[3].text, /Send an audio file/);
    assert.equal(sends[3].reply_markup, undefined, 'unknown text carries no menu markup');
  } finally {
    stub.restore();
  }
});

test('reply-keyboard label buttons trigger the mapped command', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'Label Song' });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '🎵 Library' })), env);
    const texts = botTexts(stub);
    assert.ok(texts.some((t) => t.includes('Label Song')), 'the Library label must open the library');
  } finally {
    stub.restore();
  }
});

test('non-owner text and callbacks get only a generic refusal', async () => {
  const env = ownerEnv();
  await seedReadyTrack(env, { title: 'Secret Song' });
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, fromId: 424242, text: '/library' })), env);
    const texts = botTexts(stub);
    assert.equal(texts.length, 1);
    assert.match(texts[0], /private/);
    assert.doesNotMatch(texts[0], /Secret Song/);
    const draftId = await seedDraft(env);
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 2, fromId: 424242, data: queueCallback('queue_review', draftId, 0) })),
      env
    );
    const answers = stub.requests.filter((r) => r.url.includes('/answerCallbackQuery'));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].body.text, 'Not available.');
    assert.equal((await getDraft(env.DB, draftId)).status, 'awaiting_review');
  } finally {
    stub.restore();
  }
});

test('malformed and replayed callbacks change nothing and are answered generically', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: 'garbage' })), env);
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: 'sonoraq:explode:x:0' })), env);
    const answers = stub.requests.filter((r) => r.url.includes('/answerCallbackQuery'));
    assert.equal(answers.length, 2);
    assert.ok(answers.every((r) => r.body.text === 'Not available.'));
    // Replay: same update_id is deduped, so no second answer.
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 1, data: 'garbage' })), env);
    assert.equal(stub.requests.filter((r) => r.url.includes('/answerCallbackQuery')).length, 2);
  } finally {
    stub.restore();
  }
});

// --- Library ---

test('/library paginates 5 per page and navigates with Prev/Next', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    for (let i = 1; i <= 7; i++) {
      await seedReadyTrack(env, { title: `Song ${i}`, readyAt: new Date(Date.now() + i * 1000).toISOString() });
    }
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library' })), env);
    const first = botSends(stub).at(-1);
    assert.match(first.text, /Page 1 of 2/);
    assert.match(first.text, /Song 7/, 'most recent first');
    assert.match(first.text, /Song 3/);
    assert.doesNotMatch(first.text, /Song 2/);
    const next = first.reply_markup.inline_keyboard.flat().find((b) => b.text === 'Next ›');
    assert.ok(next, 'a Next button must exist on page 1');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: next.callback_data })), env);
    const edits = stub.requests.filter((r) => r.url.includes('/editMessageText'));
    assert.equal(edits.length, 1);
    assert.match(edits[0].body.text, /Page 2 of 2/);
    assert.match(edits[0].body.text, /Song 2/);
    assert.match(edits[0].body.text, /Song 1/);
    assert.ok(edits[0].body.reply_markup.inline_keyboard.flat().some((b) => b.text === '‹ Prev'));
  } finally {
    stub.restore();
  }
});

test('/library search matches title/artist/album, first 10, no pagination', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'Aurora Song', artist: 'Someone' });
    await seedReadyTrack(env, { title: 'Other', artist: 'Aurora Band' });
    await seedReadyTrack(env, { title: 'Unrelated', artist: 'Nobody' });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library Aurora' })), env);
    const send = botSends(stub).at(-1);
    assert.match(send.text, /Aurora Song/);
    assert.match(send.text, /Aurora Band/);
    assert.doesNotMatch(send.text, /Unrelated/);
    assert.equal(send.reply_markup, undefined, 'search mode carries no pagination keyboard');
  } finally {
    stub.restore();
  }
});

test('library details, track edit, and delete-confirm flow', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const trackId = await seedReadyTrack(env, { title: 'Old Title', artist: 'Old Artist' });
    await seedDropboxAccount(env.DB);
    // Details via the library keyboard.
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library' })), env);
    const list = botSends(stub).at(-1);
    const detailsBtn = list.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('sonoraq:lib_details'));
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: detailsBtn.callback_data })), env);
    const edited = stub.requests.filter((r) => r.url.includes('/editMessageText')).at(-1);
    assert.match(edited.body.text, /Old Title/);
    assert.match(edited.body.text, /Old Artist/);
    // Edit the title through the edit_track callback + a text reply.
    const titleBtn = edited.body.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === `sonora:${trackId}:edit_track:title`);
    assert.ok(titleBtn, 'details must offer per-field edit buttons');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 3, data: titleBtn.callback_data })), env);
    const applied = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 4, messageId: 2, text: 'New Title' })), env)
    ).json();
    assert.equal(applied.edit, 'applied');
    const updated = await env.DB.prepare('SELECT title FROM tracks WHERE id = ?').bind(trackId).first();
    assert.equal(updated.title, 'New Title');
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_edits').first()).n, 0);
    // Delete with confirmation.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 5, data: queueCallback('lib_delete', trackId, 0) })),
      env
    );
    const confirm = botSends(stub).at(-1);
    assert.match(confirm.text, /Delete/);
    const yes = confirm.reply_markup.inline_keyboard.flat().find((b) => b.text === 'Yes, delete');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 6, data: yes.callback_data })), env);
    const after = await env.DB.prepare('SELECT status FROM tracks WHERE id = ?').bind(trackId).first();
    assert.equal(after.status, 'deleting');
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE track_id = ? AND type = 'cleanup'").bind(trackId).first();
    assert.ok(job, 'a cleanup job must be enqueued');
    assert.ok(botTexts(stub).some((t) => t.includes('Deleted.')));
  } finally {
    stub.restore();
  }
});

test('/cancel clears a pending track edit', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const trackId = await seedReadyTrack(env, { title: 'T' });
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, data: `sonora:${trackId}:edit_track:genre` })),
      env
    );
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_edits').first()).n, 1);
    const cancelled = await (
      await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 2, messageId: 2, text: '/cancel' })), env)
    ).json();
    assert.equal(cancelled.edit, 'cancelled');
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending_edits').first()).n, 0);
  } finally {
    stub.restore();
  }
});

// --- Queue ---

test('/queue lists drafts and Retry resets a failed draft and re-enqueues it', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const failedId = await seedDraft(env, { status: 'failed', ownerSequence: 1, messageId: 91 });
    const waitingId = await seedDraft(env, { status: 'awaiting_review', ownerSequence: 2, messageId: 92 });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/queue' })), env);
    const list = botSends(stub).at(-1);
    assert.match(list.text, /Failed/);
    assert.match(list.text, /Ready for review/);
    assert.doesNotMatch(list.text, /awaiting_review/, 'queue rows use friendly labels, not raw states');
    const retryBtn = list.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.includes('queue_retry'));
    assert.ok(retryBtn);
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 2, data: retryBtn.callback_data })), env);
    assert.equal((await getDraft(env.DB, failedId)).status, 'received');
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE payload LIKE ?").bind(`%${failedId}%`).first();
    assert.ok(job, 'retry must enqueue a new import job');
    // Review edits the queue message in place with the preview + Back.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 3, data: queueCallback('queue_review', waitingId, 0) })),
      env
    );
    const edits = stub.requests.filter((r) => r.url.includes('/editMessageText'));
    assert.ok(edits.some((r) => (r.body?.text || '').includes('Draft preview')), 'review must edit in place');
    const reviewEdit = edits.at(-1);
    assert.ok(
      reviewEdit.body.reply_markup.inline_keyboard.flat().some((b) => b.text === '◀️ Back'),
      'the review preview offers Back to the queue'
    );
  } finally {
    stub.restore();
  }
});

test('/queue Discard discards a failed draft', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    const failedId = await seedDraft(env, { status: 'failed', ownerSequence: 1, messageId: 93 });
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 1, data: queueCallback('queue_discard', failedId, 0) })),
      env
    );
    assert.equal((await getDraft(env.DB, failedId)).status, 'discarded');
    assert.ok(botTexts(stub).some((t) => t.includes('Discarded.')));
  } finally {
    stub.restore();
  }
});

// --- Status / errors / Dropbox ---

test('/status renders health without secrets', async () => {
  const env = ownerEnv();
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/status' })), env);
    const text = botTexts(stub).at(-1);
    assert.match(text, /Database: ok/);
    assert.match(text, /Telegram: sonora_test_bot/);
    assert.match(text, /Webhook: set/);
    assert.match(text, /Owner configured: yes/);
    assert.doesNotMatch(text, /123456:test-bot-token|test-encryption-key/);
  } finally {
    stub.restore();
  }
});

test('renderStatusText handles unavailable checks without leaking ids', () => {
  const text = renderStatusText({
    owner_configured: false,
    checks: [
      { name: 'd1', ok: false },
      { name: 'telegram', ok: false },
      { name: 'workers_ai', ok: true, detail: { model: 'm', responded: false } },
      { name: 'dropbox', ok: false },
      { name: 'queues', ok: true, detail: { jobs: { queued: 2 } } },
    ],
  });
  assert.match(text, /Telegram: unavailable/);
  assert.match(text, /Workers AI: m — unavailable/);
  assert.match(text, /Owner configured: no/);
});

test('/dropbox lists accounts, creates a connect state, and verify/disconnect work', async () => {
  const env = ownerEnv();
  const accountId = await seedDropboxAccount(env.DB, { label: 'Main' });
  const stub = stubExternal({});
  try {
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/dropbox' })), env);
    const send = botSends(stub).at(-1);
    assert.match(send.text, /Main: Healthy/);
    assert.doesNotMatch(send.text, /dbx-test-token|refresh/i);
    const stateRow = await env.DB.prepare('SELECT * FROM oauth_states').first();
    assert.ok(stateRow, 'a connect state must be created');
    assert.equal(stateRow.owner_id, String(OWNER));
    assert.equal(stateRow.chat_id, String(OWNER));
    assert.equal(stateRow.purpose, 'dropbox_connect');
    const connectBtn = send.reply_markup.inline_keyboard.flat().find((b) => b.url);
    assert.ok(connectBtn, 'a Connect URL button must be present');
    assert.match(connectBtn.url, /^https:\/\/www\.dropbox\.com\/oauth2\/authorize\?/);
    assert.match(connectBtn.url, /api%2Fdropbox%2Fcallback/);
    // Verify.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 2, data: queueCallback('dbx_verify', accountId, 0) })),
      env
    );
    assert.ok(botTexts(stub).some((t) => t.includes('Main: Healthy.')));
    // Disconnect with confirmation.
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 3, data: queueCallback('dbx_disconnect', accountId, 0) })),
      env
    );
    const confirm = botSends(stub).at(-1);
    const yes = confirm.reply_markup.inline_keyboard.flat().find((b) => b.text === 'Yes, disconnect');
    await worker.fetch(webhookRequest(callbackUpdate({ updateId: 4, data: yes.callback_data })), env);
    const account = await env.DB.prepare('SELECT enabled, health, refresh_token_enc FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
    assert.equal(account.enabled, 0);
    assert.equal(account.health, 'revoked');
    assert.equal(account.refresh_token_enc, 'revoked');
  } finally {
    stub.restore();
  }
});

test('every callback is answered, including queue navigation', async () => {
  const env = ownerEnv();
  const stub = stubExternal({});
  try {
    await seedReadyTrack(env, { title: 'T' });
    await worker.fetch(webhookRequest(dmTextUpdate({ updateId: 1, messageId: 1, text: '/library' })), env);
    await worker.fetch(
      webhookRequest(callbackUpdate({ updateId: 2, data: queueCallback('lib_page', 'library', 0) })),
      env
    );
    const answers = stub.requests.filter((r) => r.url.includes('/answerCallbackQuery'));
    assert.equal(answers.length, 1);
  } finally {
    stub.restore();
  }
});
