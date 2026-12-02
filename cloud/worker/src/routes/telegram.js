/**
 * Telegram webhook — the only management surface. Validates the secret
 * token, durably records the update, and returns 200 immediately. No
 * audio bytes ever enter the Queue payload.
 *
 * Only owner DMs are handled: audio creates a draft that waits for an
 * explicit approval, and commands manage the library, queue, Dropbox,
 * status, and errors. Non-private updates (groups, channels) are
 * recorded as ignored and never answered. Non-owners get only a
 * generic refusal, never library or draft detail.
 */
import { json, fail } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { verifyWebhookSecret, telegram, TELEGRAM_DOWNLOAD_LIMIT_BYTES } from '../services/telegram.js';
import { enqueueJob } from '../db/jobs.js';
import { detectAudioExtension } from '../services/audio.js';
import { isOwner } from '../services/owner.js';
import {
  createDraft,
  getDraft,
  getDraftBySourceMessage,
  getPendingEditDraft,
  transitionDraft,
  updateDraftFields,
} from '../db/drafts.js';
import {
  parseDraftMetadata,
  applyEditToMetadata,
  buildPreviewText,
  previewKeyboard,
  fieldKeyboard,
  parseCallbackData,
  validateEdit,
  FIELD_LABELS,
  DRAFT_FIELDS,
} from '../services/drafts.js';
import { publishDraft, discardDraft } from '../jobs/draftImport.js';
import { assignOwnerSequence } from '../jobs/ordering.js';
import { recordError } from '../services/errors.js';
import { healthReport } from './health.js';
import { markDeleted } from '../jobs/cleanup.js';
import {
  checkAccount,
  authorizeUrl,
  disconnectAccount,
  accountDisplayStatus,
} from '../services/dropbox.js';
import {
  REMOVE_KEYBOARD,
  mainMenuKeyboard,
  ADD_MUSIC_TEXT,
  parseCommand,
  PAGE_SIZE,
  pageCount,
  clampPage,
  libraryRowText,
  trackDetailsText,
  queueRowText,
  queueCallback,
  parseQueueCallback,
  libraryKeyboard,
  queueKeyboard,
  backToMenuButton,
  renderStatusText,
  renderSettingsText,
  renderErrorsText,
} from '../services/menus.js';

/** Telegram Bot API getFile download ceiling; the single source of truth. */
export const MAX_IMPORT_BYTES = TELEGRAM_DOWNLOAD_LIMIT_BYTES;

const GENERIC_REFUSAL = 'This bot is private and does not accept messages from this account.';
export const HELP_TEXT =
  'Send an audio file in this chat to create a draft. Drafts wait for your review: approve to publish, or edit metadata first. Nothing is published automatically. Files over about 20 MB cannot be delivered by Telegram to the bot.\n\n' +
  'Commands: /library (published tracks), /queue (drafts), /dropbox (storage), /status (health), /errors (recent errors), /cancel (stop editing).';
export const TOO_LARGE_TEXT =
  'This file is larger than about 20 MB, so Telegram cannot deliver it to the bot and it was not downloaded. Telegram itself cannot deliver files over 20 MB.';
const START_TEXT =
  'Welcome to SONORA. Send an audio file here to create a draft for review, or use the menu below to manage the library, drafts, and storage. Nothing is published without your approval.';
const MENU_TEXT =
  'Main menu\n\nChoose an action below. You can also send an audio file at any time to create a draft for review.';

/** Best-effort Telegram send: a failed send never fails the webhook. */
async function replyText(env, chatId, text, replyMarkup = null) {
  try {
    await telegram.sendMessage(env, chatId, text, { replyMarkup });
    return true;
  } catch (err) {
    console.error(JSON.stringify({ category: 'telegram_reply_failed', message: String(err.message).slice(0, 200) }));
    return false;
  }
}

async function answerQuery(env, queryId, text) {
  if (!queryId) return;
  try {
    await telegram.answerCallbackQuery(env, queryId, text);
  } catch (err) {
    console.error(JSON.stringify({ category: 'telegram_answer_failed', message: String(err.message).slice(0, 200) }));
  }
}

/** Best-effort error recording for webhook queue-send failures. */
async function recordQueueSendFailure(db, jobId, message) {
  try {
    await recordError(db, { code: null, category: 'queue_send_failed', stage: 'queue', trackId: null, message: `job ${jobId}: ${message}` });
  } catch {
    // Never throw.
  }
}

/** Replaces the preview message; returns false when there is nothing to edit. */
async function editPreviewMessage(env, draft, text, keyboard) {
  if (!draft?.preview_message_id || !draft?.telegram_chat_id) return false;
  try {
    await telegram.editMessageText(env, draft.telegram_chat_id, draft.preview_message_id, text, {
      replyMarkup: keyboard,
    });
    return true;
  } catch (err) {
    // "Message is not modified" means the preview already shows this
    // content: success, not a failure — never fall back to a duplicate.
    if (String(err.message || '').includes('message is not modified')) return true;
    console.error(JSON.stringify({ category: 'telegram_edit_failed', message: String(err.message).slice(0, 200) }));
    return false;
  }
}

async function editCallbackMessage(env, cq, text, keyboard) {
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!chatId || !messageId) return false;
  try {
    await telegram.editMessageText(env, chatId, messageId, text, { replyMarkup: keyboard });
    return true;
  } catch (err) {
    if (String(err.message || '').includes('message is not modified')) return true;
    return false;
  }
}

const EMPTY_KEYBOARD = { inline_keyboard: [] };

const PUBLISH_SUCCESS_TEXT = '✅ Published successfully.';

/**
 * Replaces the review preview in place after a confirmed publish.
 * Editing is idempotent and avoids the delete-then-send gap.
 */
async function closePublishedPreview(env, cq, draft) {
  const chatId = cq.message?.chat?.id ?? draft?.telegram_chat_id;
  const messageId = cq.message?.message_id ?? draft?.preview_message_id;
  if (chatId == null || messageId == null) return 'missing';

  const isPhoto = Boolean(cq.message?.photo?.length || typeof cq.message?.caption === 'string');
  try {
    if (isPhoto) {
      await telegram.editMessageCaption(env, chatId, messageId, PUBLISH_SUCCESS_TEXT, {
        replyMarkup: EMPTY_KEYBOARD,
      });
    } else {
      await telegram.editMessageText(env, chatId, messageId, PUBLISH_SUCCESS_TEXT, {
        replyMarkup: EMPTY_KEYBOARD,
      });
    }
    return 'replaced';
  } catch (err) {
    // Telegram reports an identical edit as "message is not modified".
    if (String(err.message || '').toLowerCase().includes('message is not modified')) {
      return 'replaced';
    }
    console.error(JSON.stringify({
      category: 'telegram_publish_confirmation_edit_failed',
      message: String(err.message || '').slice(0, 200),
    }));
  }

  // Keep the original preview if replacement fails; disable repeat approval.
  try {
    await telegram.editMessageReplyMarkup(env, chatId, messageId, EMPTY_KEYBOARD);
    return 'keyboard_removed';
  } catch (err) {
    console.error(JSON.stringify({
      category: 'telegram_publish_preview_keyboard_cleanup_failed',
      message: String(err.message || '').slice(0, 200),
    }));
    return 'failed';
  }
}

/** Sends the inline main menu as its own message. */
async function sendMainMenu(env, chatId) {
  await replyText(env, chatId, MENU_TEXT, mainMenuKeyboard());
}

/**
 * Navigation prefers editing the message the callback came from; when
 * there is no message to edit (or the edit fails), a new message is
 * sent instead so the view is never lost.
 */
async function editViewOrSend(env, cq, text, keyboard) {
  const edited = await editCallbackMessage(env, cq, text, keyboard);
  if (!edited && cq.message?.chat?.id) {
    await replyText(env, cq.message.chat.id, text, keyboard);
  }
  return edited;
}

const QUEUE_STATUSES = "'received','downloading','processing','awaiting_review','failed'";

/** SQL-level pagination: COUNT first, then one LIMIT/OFFSET page. */
async function fetchLibraryPage(db, filter, page, ownerId) {
  if (filter === 'drafts') {
    const totalRow = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM drafts WHERE owner_id = ? AND status IN (${QUEUE_STATUSES})`
      )
      .bind(String(ownerId))
      .first();
    const total = totalRow?.n ?? 0;
    const totalPages = pageCount(total, PAGE_SIZE);
    const safePage = clampPage(page, totalPages);
    const { results } = await db
      .prepare(
        `SELECT * FROM drafts WHERE owner_id = ? AND status IN (${QUEUE_STATUSES})
         ORDER BY owner_sequence IS NULL, owner_sequence ASC, created_at ASC LIMIT ? OFFSET ?`
      )
      .bind(String(ownerId), PAGE_SIZE, safePage * PAGE_SIZE)
      .all();
    return { items: results || [], total, totalPages, page: safePage };
  }
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM tracks WHERE status = 'ready' AND deleted_at IS NULL`)
    .first();
  const total = totalRow?.n ?? 0;
  const totalPages = pageCount(total, PAGE_SIZE);
  const safePage = clampPage(page, totalPages);
  const { results } = await db
    .prepare(
      `SELECT * FROM tracks WHERE status = 'ready' AND deleted_at IS NULL
       ORDER BY ready_at DESC, id DESC LIMIT ? OFFSET ?`
    )
    .bind(PAGE_SIZE, safePage * PAGE_SIZE)
    .all();
  return { items: results || [], total, totalPages, page: safePage };
}

async function renderLibraryView(db, filter, page, ownerId) {
  const { items, totalPages, page: safePage } = await fetchLibraryPage(db, filter, page, ownerId);
  if (filter === 'drafts') {
    const text = items.length
      ? ['Library — Drafts', `Page ${safePage + 1} of ${totalPages}`, '', ...items.map((d, i) => `${safePage * PAGE_SIZE + i + 1}. ${queueRowText(d)}`)].join('\n')
      : 'No drafts. Send an audio file to create one, or switch to Published.';
    return { text, keyboard: queueKeyboard(items, safePage, totalPages, { filterRow: true }) };
  }
  const text = items.length
    ? ['Library', `Page ${safePage + 1} of ${totalPages}`, '', ...items.map((t, i) => `${safePage * PAGE_SIZE + i + 1}. ${libraryRowText(t)}`)].join('\n')
    : 'The library is empty.';
  return { text, keyboard: libraryKeyboard(items, safePage, totalPages, { filter }) };
}

async function fetchQueuePage(db, page, ownerId) {
  const totalRow = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM drafts WHERE owner_id = ? AND status IN (${QUEUE_STATUSES})`
    )
    .bind(String(ownerId))
    .first();
  const total = totalRow?.n ?? 0;
  const totalPages = pageCount(total, PAGE_SIZE);
  const safePage = clampPage(page, totalPages);
  const { results } = await db
    .prepare(
      `SELECT * FROM drafts WHERE owner_id = ?
       AND status IN (${QUEUE_STATUSES})
       ORDER BY owner_sequence IS NULL, owner_sequence ASC, created_at ASC LIMIT ? OFFSET ?`
    )
    .bind(String(ownerId), PAGE_SIZE, safePage * PAGE_SIZE)
    .all();
  return { items: results || [], total, totalPages, page: safePage };
}

async function renderQueueView(db, page, ownerId) {
  const { items, totalPages, page: safePage } = await fetchQueuePage(db, page, ownerId);
  const text = items.length
    ? ['Import queue', `Page ${safePage + 1} of ${totalPages}`, '', ...items.map((d, i) => `${safePage * PAGE_SIZE + i + 1}. ${queueRowText(d)}`)].join('\n')
    : 'The import queue is empty.';
  return { text, keyboard: queueKeyboard(items, safePage, totalPages) };
}

/**
 * The Dropbox view, shared by the /dropbox command (new message) and
 * the nav_dropbox callback (message edit). Creating the connect state
 * is part of rendering: every render mints a fresh 10-minute state.
 */
async function buildDropboxView(env, db, ownerId, chatId) {
  const { results } = await db
    .prepare(
      `SELECT id, label, enabled, health, quota_used, quota_total, last_verified_at, display_name
       FROM dropbox_accounts ORDER BY created_at`
    )
    .all();
  const accounts = results || [];
  const lines = ['Dropbox accounts', ''];
  for (const account of accounts) {
    const quota =
      account.quota_used != null && account.quota_total != null
        ? `, ${(account.quota_used / 1024 / 1024).toFixed(1)} / ${(account.quota_total / 1024 / 1024).toFixed(1)} MB used`
        : '';
    lines.push(
      `${account.label || 'Dropbox account'}: ${accountDisplayStatus(account)}${quota}${account.last_verified_at ? `, last verified ${account.last_verified_at}` : ''}`
    );
  }
  if (!accounts.length) lines.push('No Dropbox accounts connected.');
  const rows = [];
  try {
    const state = crypto.randomUUID();
    await db
      .prepare('INSERT INTO oauth_states (state, admin_id, owner_id, chat_id, purpose, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(state, '', String(ownerId), String(chatId), 'dropbox_connect', new Date(Date.now() + 10 * 60 * 1000).toISOString())
      .run();
    rows.push([{ text: 'Connect Dropbox', url: authorizeUrl(env, { state }) }]);
  } catch {
    lines.push('Dropbox connect is unavailable: check the Worker configuration.');
  }
  for (const account of accounts) {
    const buttons = [{ text: `Verify: ${account.label}`, callback_data: queueCallback('dbx_verify', account.id, 0) }];
    if (account.enabled) {
      buttons.push({ text: `Disconnect: ${account.label}`, callback_data: queueCallback('dbx_disconnect', account.id, 0) });
    }
    rows.push(buttons);
  }
  rows.push([backToMenuButton()]);
  return { text: lines.join('\n'), keyboard: rows.length ? { inline_keyboard: rows } : null };
}

/** Shared retry for failed drafts (queue_retry and the draft retry button). */
async function retryDraft(env, db, draft) {
  const reset = await transitionDraft(db, draft.id, ['failed'], 'received');
  if (!reset.transitioned) return false;
  const meta = parseDraftMetadata(draft);
  const jobId = await enqueueJob(db, { type: 'import', trackId: null, payload: { draft_id: draft.id, ext: meta.ext || 'mp3' } });
  try {
    await env.IMPORT_QUEUE.send({ jobId, draftId: draft.id });
  } catch (err) {
    console.error(JSON.stringify({ category: 'queue_send_failed', jobId, message: String(err.message).slice(0, 200) }));
    await recordQueueSendFailure(db, jobId, err.message);
  }
  return true;
}

export async function handleWebhook(request, env) {
  if (!verifyWebhookSecret(env, request.headers.get('x-telegram-bot-api-secret-token'))) {
    return fail(401, 'unauthorized', 'invalid webhook secret');
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return fail(400, 'bad_request', 'invalid JSON');
  }
  if (!update || typeof update.update_id !== 'number') return fail(400, 'bad_request', 'missing update_id');

  const db = env.DB;

  // Durable dedupe: the primary key on update_id makes replay harmless.
  const inserted = await db
    .prepare('INSERT OR IGNORE INTO telegram_updates (update_id, chat_id, message_id, status) VALUES (?, ?, ?, ?)')
    .bind(update.update_id, String(extractChatId(update)), extractMessageId(update), 'received')
    .run();
  if (inserted.meta.changes === 0) return json({ ok: true, duplicate: true });

  // Owner callbacks never touch any other path.
  if (update.callback_query) {
    await handleCallbackQuery(env, update);
    await markUpdate(db, update.update_id, 'callback_handled');
    return json({ ok: true });
  }

  // Private chats are the draft workflow. Everything else (groups,
  // channels, edited messages, ...) is recorded as ignored and gets
  // NO Telegram reply.
  const message = update.message;
  if (message && message.chat?.type === 'private') {
    return handleDirectMessage(env, update, message);
  }
  await markUpdate(db, update.update_id, 'ignored');
  return json({ ok: true, ignored: true });
}

/**
 * Audio/document sent in a private chat. Voice messages are not drafts:
 * only the audio and document fields with an audio MIME type or a known
 * audio extension are accepted.
 */
function extractDmAudio(message) {
  const media = message.audio || message.document;
  if (!media) return null;
  if (message.document) {
    const mime = String(media.mime_type || '').toLowerCase();
    const name = String(media.file_name || '').toLowerCase();
    const audioMime = mime.startsWith('audio/') || mime === 'application/octet-stream';
    const audioExt = /\.(mp3|m4a|mp4|aac|ogg|oga|opus|flac|wav|wave)$/.test(name);
    if (!audioMime && !audioExt) return null;
  }
  const filename = media.file_name || `track-${message.message_id}`;
  return {
    messageId: message.message_id,
    chatId: String(message.chat.id),
    fileId: media.file_id,
    fileUniqueId: media.file_unique_id,
    fileSize: media.file_size ?? null,
    durationSeconds: typeof media.duration === 'number' ? media.duration : null,
    mimeType: media.mime_type || 'audio/mpeg',
    filename,
    title: message.audio?.title || null,
    performer: message.audio?.performer || null,
  };
}

async function handleDirectMessage(env, update, message) {
  const db = env.DB;
  const fromId = message.from?.id;
  const chatId = message.chat.id;

  // Fail closed: without a valid allowlist, or for anyone not on it, the
  // only response is a generic refusal. Nothing is created, and no draft
  // or library detail ever leaks to a non-owner.
  if (!isOwner(env, fromId)) {
    await replyText(env, chatId, GENERIC_REFUSAL);
    await markUpdate(db, update.update_id, 'ignored');
    return json({ ok: true, ignored: true });
  }

  const audio = extractDmAudio(message);
  if (audio) return createDraftFromDm(env, update, message, audio);

  if (typeof message.text === 'string') {
    return handleOwnerText(env, update, message, fromId, message.text);
  }

  await replyText(env, chatId, HELP_TEXT);
  await markUpdate(db, update.update_id, 'ignored');
  return json({ ok: true, help: true });
}

async function createDraftFromDm(env, update, message, audio) {
  const db = env.DB;
  const chatId = message.chat.id;
  const fromId = message.from.id;

  const existing = await getDraftBySourceMessage(db, chatId, audio.messageId);
  if (existing) {
    await markUpdate(db, update.update_id, 'duplicate');
    return json({ ok: true, duplicate: true, draftId: existing.id });
  }

  const draftId = crypto.randomUUID();
  const ext = detectAudioExtension(audio.mimeType, audio.filename);
  const initialMetadata = {
    fields: {},
    duration_seconds: audio.durationSeconds ?? null,
    file_size_bytes: audio.fileSize ?? null,
    filename: audio.filename,
    mime_type: audio.mimeType,
    ext,
    cover_present: false,
    cover_mime: null,
    telegram_title: audio.title,
    telegram_performer: audio.performer,
    caption: message.caption ?? null,
  };

  // The sequence is assigned atomically BEFORE enqueue so drafts from
  // one owner are processed in arrival order (see jobs/ordering.js).
  // A consumed number is never reused if creation then races.
  const ownerSequence = await assignOwnerSequence(db, fromId);

  let draft;
  try {
    draft = await createDraft(db, {
      id: draftId,
      ownerId: fromId,
      fileId: audio.fileId,
      chatId,
      messageId: audio.messageId,
      idempotencyKey: `telegram:${update.update_id}`,
      ownerSequence,
    });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      const raced = await getDraftBySourceMessage(db, chatId, audio.messageId);
      await markUpdate(db, update.update_id, 'duplicate');
      return json({ ok: true, duplicate: true, draftId: raced?.id ?? draftId });
    }
    throw err;
  }

  // The draft shares its id with a 'pending' track row: invisible to the
  // manifest, but it lets the Dropbox pool and cleanup reuse the track id.
  try {
    await db
      .prepare(
        `INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status, source_metadata)
         VALUES (?, ?, ?, 'pending', ?)`
      )
      .bind(
        draftId,
        String(chatId),
        audio.messageId,
        JSON.stringify({
          draft: true,
          fileId: audio.fileId,
          fileUniqueId: audio.fileUniqueId,
          filename: audio.filename,
          mimeType: audio.mimeType,
          durationSeconds: audio.durationSeconds,
          title: audio.title,
          performer: audio.performer,
        })
      )
      .run();
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      await markUpdate(db, update.update_id, 'duplicate');
      return json({ ok: true, duplicate: true, draftId });
    }
    await db.prepare('DELETE FROM drafts WHERE id = ?').bind(draftId).run().catch(() => {});
    throw err;
  }

  await updateDraftFields(db, draftId, { metadata_json: JSON.stringify(initialMetadata) });
  draft = { ...draft, metadata_json: JSON.stringify(initialMetadata) };

  if (audio.fileSize && audio.fileSize > MAX_IMPORT_BYTES) {
    await transitionDraft(db, draftId, ['received'], 'failed', { failureReason: 'file_too_large' });
    await db
      .prepare(`UPDATE tracks SET status='failed', error=?, updated_at=? WHERE id=?`)
      .bind('file_too_large: Telegram Bot API caps downloads at 20 MB', nowIso(), draftId)
      .run();
    await replyText(env, chatId, TOO_LARGE_TEXT);
    await markUpdate(db, update.update_id, 'rejected');
    return json({ ok: true, rejected: 'file_too_large', draftId });
  }

  const jobId = await enqueueJob(db, {
    type: 'import',
    trackId: null,
    payload: { draft_id: draftId, ext },
  });
  await markUpdate(db, update.update_id, 'queued');

  try {
    await env.IMPORT_QUEUE.send({ jobId, draftId });
  } catch (err) {
    // The job row survives; the cron re-enqueues anything stuck in 'queued'.
    console.error(JSON.stringify({ category: 'queue_send_failed', jobId, message: String(err.message).slice(0, 200) }));
    await recordQueueSendFailure(db, jobId, err.message);
    return json({ ok: true, queued: false, jobId, draftId });
  }

  await replyText(
    env,
    chatId,
    `Received "${audio.filename}". Preparing a draft preview for your review — nothing will be published without your approval.`
  );
  return json({ ok: true, jobId, draftId });
}

async function getPendingTrackEdit(db, ownerId) {
  return db
    .prepare(
      `SELECT * FROM pending_edits WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1`
    )
    .bind(String(ownerId))
    .first();
}

async function handleOwnerText(env, update, message, fromId, text) {
  const db = env.DB;
  const chatId = message.chat.id;

  // Nav-only labels typed or pasted as text: Add Music and Settings
  // have no slash command, so they are handled here before parsing.
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed === '📥 Add Music') {
    await replyText(env, chatId, ADD_MUSIC_TEXT, {
      inline_keyboard: [[backToMenuButton()]],
    });
    await markUpdate(db, update.update_id, 'add_music');
    return json({ ok: true, addMusic: true });
  }
  if (trimmed === '⚙️ Settings') {
    await handleSettingsCommand(env, update, chatId, fromId);
    return json({ ok: true, settings: true });
  }

  const parsed = parseCommand(text);

  // Commands always win over a pending edit value.
  if (parsed) {
    const { command, arg } = parsed;
    if (command === '/cancel') {
      const hadDraft = await getPendingEditDraft(db, chatId, fromId);
      const hadTrack = await getPendingTrackEdit(db, fromId);
      await db.prepare('DELETE FROM pending_edits WHERE owner_id = ?').bind(String(fromId)).run();
      if (hadDraft) await updateDraftFields(db, hadDraft.id, { pending_edit: null });
      if (hadDraft || hadTrack) {
        await replyText(env, chatId, 'Editing cancelled.');
        await markUpdate(db, update.update_id, 'edit_cancelled');
        return json({ ok: true, edit: 'cancelled' });
      }
      await replyText(env, chatId, HELP_TEXT);
      await markUpdate(db, update.update_id, 'ignored');
      return json({ ok: true, help: true });
    }
    if (command === '/start') {
      // One message removes the stale reply keyboard; a second message
      // carries the inline main menu (one reply_markup per message).
      await replyText(env, chatId, START_TEXT, REMOVE_KEYBOARD);
      await sendMainMenu(env, chatId);
      await markUpdate(db, update.update_id, 'start');
      return json({ ok: true, start: true });
    }
    if (command === '/help') {
      await replyText(env, chatId, HELP_TEXT);
      await markUpdate(db, update.update_id, 'help');
      return json({ ok: true, help: true });
    }
    if (command === '/library') return handleLibraryCommand(env, update, chatId, fromId, arg, 0);
    if (command === '/queue') return handleQueueCommand(env, update, chatId, fromId, 0);
    if (command === '/status') return handleStatusCommand(env, update, chatId);
    if (command === '/errors') return handleErrorsCommand(env, update, chatId);
    if (command === '/dropbox') return handleDropboxCommand(env, update, chatId, fromId);
  }

  // A pending draft metadata edit consumes the next non-command text.
  const pending = await getPendingEditDraft(db, chatId, fromId);
  if (pending) {
    const field = pending.pending_edit;
    const check = validateEdit(field, text);
    if (!check.ok) {
      await replyText(
        env,
        chatId,
        `That value was not accepted: ${check.error}. Send a new value, or /cancel to stop editing.`
      );
      await markUpdate(db, update.update_id, 'edit_rejected');
      return json({ ok: true, edit: 'rejected' });
    }
    const meta = applyEditToMetadata(parseDraftMetadata(pending), field, check.value);
    await updateDraftFields(db, pending.id, {
      metadata_json: JSON.stringify(meta),
      pending_edit: null,
    });
    const updated = await getDraft(db, pending.id);
    const rendered = await editPreviewMessage(env, updated, buildPreviewText(updated), previewKeyboard(updated.id, { status: updated.status }));
    if (!rendered) {
      await replyText(env, chatId, buildPreviewText(updated), previewKeyboard(updated.id, { status: updated.status }));
    }
    await markUpdate(db, update.update_id, 'edit_applied');
    return json({ ok: true, edit: 'applied', draftId: pending.id });
  }

  // A pending published-track edit consumes the next non-command text.
  const trackEdit = await getPendingTrackEdit(db, fromId);
  if (trackEdit) {
    const check = validateEdit(trackEdit.field, text);
    if (!check.ok) {
      await replyText(
        env,
        chatId,
        `That value was not accepted: ${check.error}. Send a new value, or /cancel to stop editing.`
      );
      await markUpdate(db, update.update_id, 'edit_rejected');
      return json({ ok: true, edit: 'rejected' });
    }
    const track = await db
      .prepare(`SELECT * FROM tracks WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`)
      .bind(trackEdit.track_id)
      .first();
    await db.prepare('DELETE FROM pending_edits WHERE id = ?').bind(trackEdit.id).run();
    if (!track) {
      await replyText(env, chatId, 'That track is no longer available.');
      await markUpdate(db, update.update_id, 'edit_rejected');
      return json({ ok: true, edit: 'rejected' });
    }
    await db
      .prepare(`UPDATE tracks SET ${trackEdit.field} = ?, updated_at = ? WHERE id = ?`)
      .bind(check.value, nowIso(), trackEdit.track_id)
      .run();
    const updated = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackEdit.track_id).first();
    await replyText(env, chatId, `Updated ${FIELD_LABELS[trackEdit.field].toLowerCase()}.\n\n${trackDetailsText(updated)}`);
    await markUpdate(db, update.update_id, 'edit_applied');
    return json({ ok: true, edit: 'applied', trackId: trackEdit.track_id });
  }

  await replyText(env, chatId, HELP_TEXT);
  await markUpdate(db, update.update_id, 'ignored');
  return json({ ok: true, help: true });
}

async function handleLibraryCommand(env, update, chatId, ownerId, query, page) {
  const db = env.DB;
  if (query) {
    // Search mode: first 10 matches on title/artist/album, no pagination.
    // The query is deliberately NOT carried in callback data: callback
    // data is capped at 64 bytes and is user-controlled, so a search
    // query would truncate or need escaping; typed /library <query>
    // stays the search entry point and the result is a plain list.
    const like = `%${query}%`;
    const { results } = await db
      .prepare(
        `SELECT * FROM tracks WHERE status = 'ready' AND deleted_at IS NULL
         AND (title LIKE ? OR artist LIKE ? OR album LIKE ?)
         ORDER BY ready_at DESC, id DESC LIMIT 10`
      )
      .bind(like, like, like)
      .all();
    const rows = results || [];
    const text = rows.length
      ? ['Search results', '', ...rows.map((t, i) => `${i + 1}. ${libraryRowText(t)}`)].join('\n')
      : `No published tracks match "${query}".`;
    await replyText(env, chatId, text);
    await markUpdate(db, update.update_id, 'library_search');
    return json({ ok: true, library: 'search', count: rows.length });
  }
  const { text, keyboard } = await renderLibraryView(db, 'published', page, ownerId);
  await replyText(env, chatId, text, keyboard);
  await markUpdate(db, update.update_id, 'library');
  return json({ ok: true, library: 'browse', page });
}

async function handleQueueCommand(env, update, chatId, ownerId, page) {
  const db = env.DB;
  const { text, keyboard, page: safePage } = await renderQueueView(db, page, ownerId);
  await replyText(env, chatId, text, keyboard);
  await markUpdate(db, update.update_id, 'queue');
  return json({ ok: true, queue: true, page: safePage });
}

async function handleStatusCommand(env, update, chatId) {
  const report = await healthReport(env);
  await replyText(env, chatId, renderStatusText(report));
  await markUpdate(env.DB, update.update_id, 'status');
  return json({ ok: true, status: true });
}

async function handleErrorsCommand(env, update, chatId) {
  const db = env.DB;
  const { results } = await db
    .prepare('SELECT id, code, category, stage, track_id, message, created_at FROM error_log ORDER BY created_at DESC LIMIT 10')
    .all();
  const dead = await db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'dead'`).first();
  await replyText(env, chatId, renderErrorsText(results || [], dead?.n ?? 0));
  await markUpdate(db, update.update_id, 'errors');
  return json({ ok: true, errors: true });
}

async function handleDropboxCommand(env, update, chatId, ownerId) {
  const { text, keyboard } = await buildDropboxView(env, env.DB, ownerId, chatId);
  await replyText(env, chatId, text, keyboard);
  await markUpdate(env.DB, update.update_id, 'dropbox');
  return json({ ok: true, dropbox: true });
}

/** Settings as a command-style view (typed ⚙️ Settings label). */
async function handleSettingsCommand(env, update, chatId, ownerId) {
  const report = await healthReport(env);
  const { keyboard } = await buildSettingsKeyboard(env.DB);
  await replyText(env, chatId, renderSettingsText(report), keyboard);
  await markUpdate(env.DB, update.update_id, 'settings');
  return json({ ok: true, settings: true });
}

/**
 * Settings keyboard: only controls that genuinely work. Per-account
 * Verify/Disconnect reuse the existing Dropbox callbacks; Re-check
 * re-runs the health report; Dropbox opens the connect/verify view;
 * Back returns to the main menu. No decorative toggles exist.
 */
async function buildSettingsKeyboard(db) {
  const { results } = await db
    .prepare('SELECT id, label, enabled FROM dropbox_accounts ORDER BY created_at')
    .all();
  const rows = [];
  for (const account of results || []) {
    const buttons = [{ text: `Verify: ${account.label}`, callback_data: queueCallback('dbx_verify', account.id, 0) }];
    if (account.enabled) {
      buttons.push({ text: `Disconnect: ${account.label}`, callback_data: queueCallback('dbx_disconnect', account.id, 0) });
    }
    rows.push(buttons);
  }
  rows.push([{ text: '🔄 Re-check status', callback_data: queueCallback('settings_refresh', 'nav', 0) }]);
  rows.push([{ text: '☁️ Dropbox', callback_data: queueCallback('nav_dropbox', 'nav', 0) }]);
  rows.push([backToMenuButton()]);
  return { inline_keyboard: rows };
}

/**
 * Callback queries. Callback data is never trusted: the entity is
 * re-fetched from D1, the sender must be on the allowlist (and, for
 * drafts, be the draft's owner), and the current state must allow the
 * action. Every callback is answered — promptly, before any slow
 * work — including forged or stale ones, which get only a generic
 * reply and change nothing.
 */
async function handleCallbackQuery(env, update) {
  const db = env.DB;
  const cq = update.callback_query || {};
  // Private-chat context is required for every callback that carries a
  // message: a callback from a group/supergroup chat, or an inline
  // message with no chat at all, gets only a generic answer and changes
  // nothing. This gate runs before the owner check so a group callback
  // can never reach a handler, owner or not.
  if (!cq.message?.chat || cq.message.chat.type !== 'private') {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }
  const userId = cq.from?.id;
  if (!isOwner(env, userId)) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }

  const draftParsed = parseCallbackData(cq.data);
  if (draftParsed) {
    if (draftParsed.action === 'edit_track') {
      await handleTrackEditCallback(env, cq, draftParsed);
      return;
    }
    await handleDraftCallback(env, cq, draftParsed);
    return;
  }

  const queueParsed = parseQueueCallback(cq.data);
  if (queueParsed) {
    await handleQueueCallback(env, update, cq, queueParsed);
    return;
  }

  await answerQuery(env, cq.id, 'Not available.');
}

async function handleTrackEditCallback(env, cq, parsed) {
  const db = env.DB;
  const userId = cq.from?.id;
  const chatId = cq.message?.chat?.id;
  const track = await db
    .prepare(`SELECT * FROM tracks WHERE id = ? AND status = 'ready' AND deleted_at IS NULL`)
    .bind(parsed.draftId)
    .first();
  if (!track) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }
  // Replace any existing pending edit for this owner+track.
  await db.prepare('DELETE FROM pending_edits WHERE owner_id = ? AND track_id = ?').bind(String(userId), track.id).run();
  await db
    .prepare('INSERT INTO pending_edits (id, owner_id, track_id, field, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), String(userId), track.id, parsed.field, nowIso())
    .run();
  const label = FIELD_LABELS[parsed.field].toLowerCase();
  await answerQuery(env, cq.id, `Send the new ${label} as a message.`);
  if (chatId) {
    await replyText(env, chatId, `Send the new ${label} as a message. Send /cancel to stop editing.`);
  }
}

async function handleDraftCallback(env, cq, parsed) {
  const db = env.DB;
  const userId = cq.from?.id;
  const draft = await getDraft(db, parsed.draftId);
  if (!draft || String(draft.owner_id) !== String(userId)) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }
  const chatId = cq.message?.chat?.id ?? draft.telegram_chat_id;

  if (parsed.action === 'approve') {
    if (draft.status === 'published') {
      await answerQuery(env, cq.id, 'Already published.');
      await closePublishedPreview(env, cq, draft);
      return;
    }
    if (draft.status === 'approved' || draft.status === 'publishing') {
      await answerQuery(env, cq.id, 'Your approval is already being processed.');
      return;
    }
    if (draft.status !== 'awaiting_review') {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    await answerQuery(env, cq.id, 'Publishing…');
    const result = await publishDraft(env, draft.id);
    const updated = await getDraft(db, draft.id);
    const publishedTrack = await db
      .prepare('SELECT status, deleted_at FROM tracks WHERE id = ?')
      .bind(draft.id)
      .first();
    const isPublished =
      updated?.status === 'published' &&
      publishedTrack?.status === 'ready' &&
      !publishedTrack.deleted_at;

    if (isPublished) {
      const previewState = await closePublishedPreview(env, cq, updated);
      if (previewState !== 'replaced' && !result.already) {
        await replyText(env, chatId, PUBLISH_SUCCESS_TEXT);
      }
    } else if (result.error === 'missing_fields') {
      await replyText(env, chatId, `Before approval, fill in: ${result.missing.join(', ')}. Use Edit metadata.`);
    } else {
      await replyText(env, chatId, 'Publishing failed. The draft was not published.');
    }
    return;
  }

  if (parsed.action === 'discard') {
    if (draft.status === 'discarded') {
      await answerQuery(env, cq.id, 'Already discarded.');
      await editPreviewMessage(
        env,
        draft,
        buildPreviewText(draft, { heading: 'Discarded', footer: 'The draft and its stored files were discarded.' }),
        EMPTY_KEYBOARD
      );
      return;
    }
    if (!['awaiting_review', 'failed'].includes(draft.status)) {
      await answerQuery(env, cq.id, 'This draft can no longer be discarded.');
      return;
    }
    await answerQuery(env, cq.id, 'Discarding…');
    const result = await discardDraft(env, draft.id);
    if (result.ok) {
      const updated = await getDraft(db, draft.id);
      await editPreviewMessage(
        env,
        updated,
        buildPreviewText(updated, { heading: 'Discarded', footer: 'The draft and its stored files were discarded.' }),
        EMPTY_KEYBOARD
      );
    } else {
      await replyText(env, chatId, 'Could not delete the stored files. Please try again.');
    }
    return;
  }

  if (parsed.action === 'edit_meta') {
    if (draft.status !== 'awaiting_review') {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    await updateDraftFields(db, draft.id, { pending_edit: null });
    await answerQuery(env, cq.id, 'Choose a field to edit.');
    await replyText(env, chatId, 'Choose the field to edit:', fieldKeyboard(draft.id));
    return;
  }

  if (parsed.action === 'edit_field') {
    if (draft.status !== 'awaiting_review') {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    await updateDraftFields(db, draft.id, { pending_edit: parsed.field });
    const label = FIELD_LABELS[parsed.field].toLowerCase();
    await answerQuery(env, cq.id, `Send the new ${label} as a message.`);
    await replyText(env, chatId, `Send the new ${label} as a message. Send /cancel to stop editing.`);
    return;
  }

  if (parsed.action === 'retry') {
    if (draft.status !== 'failed') {
      await answerQuery(env, cq.id, 'This draft cannot be retried.');
      return;
    }
    await answerQuery(env, cq.id, 'Retrying…');
    const ok = await retryDraft(env, db, draft);
    if (ok) {
      await replyText(env, chatId, 'Retrying that draft.');
    } else {
      await replyText(env, chatId, 'That draft could not be retried.');
    }
    return;
  }

  if (parsed.action === 'cancel_edit') {
    const fresh = await getDraft(db, draft.id);
    if (fresh?.pending_edit) {
      await updateDraftFields(db, draft.id, { pending_edit: null });
      await answerQuery(env, cq.id, 'Editing cancelled.');
    } else {
      await answerQuery(env, cq.id, 'Nothing to edit.');
    }
    return;
  }

  await answerQuery(env, cq.id, 'Not available.');
}

async function handleQueueCallback(env, update, cq, parsed) {
  const db = env.DB;
  const userId = cq.from?.id;
  const chatId = cq.message?.chat?.id;

  if (parsed.action === 'noop') {
    await answerQuery(env, cq.id, 'OK');
    return;
  }

  // --- Inline navigation: answer promptly, then edit in place. ---
  if (parsed.action === 'nav_home') {
    await answerQuery(env, cq.id, 'OK');
    await editViewOrSend(env, cq, MENU_TEXT, mainMenuKeyboard());
    return;
  }

  if (parsed.action === 'nav_library') {
    await answerQuery(env, cq.id, 'OK');
    const { text, keyboard } = await renderLibraryView(db, 'published', 0, userId);
    await editViewOrSend(env, cq, text, keyboard);
    return;
  }

  if (parsed.action === 'nav_add_music') {
    await answerQuery(env, cq.id, 'OK');
    await editViewOrSend(env, cq, ADD_MUSIC_TEXT, { inline_keyboard: [[backToMenuButton()]] });
    return;
  }

  if (parsed.action === 'nav_queue') {
    await answerQuery(env, cq.id, 'OK');
    const { text, keyboard } = await renderQueueView(db, 0, userId);
    await editViewOrSend(env, cq, text, keyboard);
    return;
  }

  if (parsed.action === 'nav_dropbox') {
    await answerQuery(env, cq.id, 'OK');
    if (chatId) {
      const { text, keyboard } = await buildDropboxView(env, db, userId, chatId);
      await editViewOrSend(env, cq, text, keyboard);
    }
    return;
  }

  if (parsed.action === 'nav_status') {
    await answerQuery(env, cq.id, 'OK');
    const report = await healthReport(env);
    await editViewOrSend(env, cq, renderStatusText(report), {
      inline_keyboard: [
        [{ text: '🔄 Re-check status', callback_data: queueCallback('nav_status', 'nav', 0) }],
        [backToMenuButton()],
      ],
    });
    return;
  }

  if (parsed.action === 'nav_help') {
    await answerQuery(env, cq.id, 'OK');
    await editViewOrSend(env, cq, HELP_TEXT, { inline_keyboard: [[backToMenuButton()]] });
    return;
  }

  if (parsed.action === 'nav_settings' || parsed.action === 'settings_refresh') {
    await answerQuery(env, cq.id, 'OK');
    const report = await healthReport(env);
    const keyboard = await buildSettingsKeyboard(db);
    await editViewOrSend(env, cq, renderSettingsText(report), keyboard);
    return;
  }

  if (parsed.action === 'lib_filter') {
    await answerQuery(env, cq.id, 'OK');
    const { text, keyboard } = await renderLibraryView(db, parsed.id, 0, userId);
    await editViewOrSend(env, cq, text, keyboard);
    return;
  }

  if (parsed.action === 'lib_page') {
    await answerQuery(env, cq.id, 'OK');
    if (chatId) {
      const filter = parsed.id === 'drafts' ? 'drafts' : 'published';
      const { text, keyboard } = await renderLibraryView(db, filter, parsed.page, userId);
      await editCallbackMessage(env, cq, text, keyboard);
    }
    return;
  }

  if (parsed.action === 'lib_details') {
    const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(parsed.id).first();
    if (!track || track.status !== 'ready' || track.deleted_at) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'OK');
    const editButtons = DRAFT_FIELDS.map((field) => ({
      text: FIELD_LABELS[field],
      callback_data: `sonora:${track.id}:edit_track:${field}`,
    }));
    const keyboard = {
      inline_keyboard: [
        editButtons,
        [
          { text: 'Delete', callback_data: queueCallback('lib_delete', track.id, parsed.page) },
          { text: 'Back', callback_data: queueCallback('lib_page', 'library', parsed.page) },
        ],
      ],
    };
    const edited = await editCallbackMessage(env, cq, trackDetailsText(track), keyboard);
    if (!edited && chatId) await replyText(env, chatId, trackDetailsText(track), keyboard);
    return;
  }

  if (parsed.action === 'lib_delete') {
    const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(parsed.id).first();
    if (!track || track.status !== 'ready' || track.deleted_at) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'OK');
    const keyboard = {
      inline_keyboard: [
        [
          { text: 'Yes, delete', callback_data: queueCallback('lib_delete_confirm', track.id, parsed.page) },
          { text: 'No', callback_data: queueCallback('lib_details', track.id, parsed.page) },
        ],
      ],
    };
    if (chatId) await replyText(env, chatId, `Delete "${libraryRowText(track)}"? This removes it from the catalog and deletes its stored files.`, keyboard);
    return;
  }

  if (parsed.action === 'lib_delete_confirm') {
    const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(parsed.id).first();
    if (!track || track.deleted_at || track.status === 'deleted') {
      await answerQuery(env, cq.id, 'Already deleted.');
      return;
    }
    await answerQuery(env, cq.id, 'Deleting…');
    const marked = await markDeleted(env, track.id);
    if (!marked) {
      if (chatId) await replyText(env, chatId, 'That track is already deleted.');
      return;
    }
    const jobId = await enqueueJob(db, { type: 'cleanup', trackId: track.id, payload: null });
    try {
      await env.IMPORT_QUEUE.send({ jobId, trackId: track.id });
    } catch (err) {
      console.error(JSON.stringify({ category: 'queue_send_failed', jobId, message: String(err.message).slice(0, 200) }));
      await recordQueueSendFailure(db, jobId, err.message);
    }
    if (chatId) await replyText(env, chatId, 'Deleted. The track is removed from the catalog and its files are being cleaned up.');
    return;
  }

  if (parsed.action === 'lib_edit') {
    const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(parsed.id).first();
    if (!track || track.status !== 'ready' || track.deleted_at) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'Choose a field to edit.');
    if (chatId) {
      const keyboard = {
        inline_keyboard: [
          DRAFT_FIELDS.map((field) => ({ text: FIELD_LABELS[field], callback_data: `sonora:${track.id}:edit_track:${field}` })),
          [{ text: 'Back', callback_data: queueCallback('lib_details', track.id, parsed.page) }],
        ],
      };
      await replyText(env, chatId, 'Choose the field to edit:', keyboard);
    }
    return;
  }

  if (parsed.action === 'queue_page') {
    await answerQuery(env, cq.id, 'OK');
    if (chatId) {
      const { text, keyboard } = await renderQueueView(db, parsed.page, userId);
      await editCallbackMessage(env, cq, text, keyboard);
    }
    return;
  }

  if (parsed.action === 'queue_review') {
    const draft = await getDraft(db, parsed.id);
    if (!draft || String(draft.owner_id) !== String(userId)) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    // Both awaiting-review and failed drafts can be reviewed: a failed
    // draft's preview carries Retry/Discard instead of Publish/Edit.
    if (!['awaiting_review', 'failed'].includes(draft.status)) {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    await answerQuery(env, cq.id, 'OK');
    const keyboard = previewKeyboard(draft.id, {
      status: draft.status,
      backCallback: queueCallback('queue_page', 'queue', parsed.page),
    });
    const edited = await editCallbackMessage(env, cq, buildPreviewText(draft), keyboard);
    if (!edited && chatId) await replyText(env, chatId, buildPreviewText(draft), keyboard);
    return;
  }

  if (parsed.action === 'queue_retry') {
    const draft = await getDraft(db, parsed.id);
    if (!draft || String(draft.owner_id) !== String(userId)) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    if (draft.status !== 'failed') {
      await answerQuery(env, cq.id, 'This draft cannot be retried.');
      return;
    }
    await answerQuery(env, cq.id, 'Retrying…');
    const ok = await retryDraft(env, db, draft);
    if (chatId) await replyText(env, chatId, ok ? 'Retrying that draft.' : 'That draft could not be retried.');
    return;
  }

  if (parsed.action === 'queue_discard') {
    const draft = await getDraft(db, parsed.id);
    if (!draft || String(draft.owner_id) !== String(userId)) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    if (!['awaiting_review', 'failed'].includes(draft.status)) {
      await answerQuery(env, cq.id, 'This draft can no longer be discarded.');
      return;
    }
    await answerQuery(env, cq.id, 'Discarding…');
    const result = await discardDraft(env, draft.id);
    if (result.ok) {
      if (chatId) await replyText(env, chatId, 'Discarded.');
    } else {
      if (chatId) await replyText(env, chatId, 'Could not delete the stored files. Please try again.');
    }
    return;
  }

  if (parsed.action === 'dbx_verify') {
    const account = await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(parsed.id).first();
    if (!account) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'Checking…');
    const result = await checkAccount(db, env, account);
    if (chatId) {
      await replyText(
        env,
        chatId,
        result.ok
          ? `${account.label}: Healthy.`
          : `${account.label}: check failed — ${String(result.error || 'unknown error').slice(0, 200)}`
      );
    }
    return;
  }

  if (parsed.action === 'dbx_disconnect') {
    const account = await db.prepare('SELECT id, label FROM dropbox_accounts WHERE id = ?').bind(parsed.id).first();
    if (!account) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'OK');
    const keyboard = {
      inline_keyboard: [[
        { text: 'Yes, disconnect', callback_data: queueCallback('dbx_disconnect_confirm', account.id, 0) },
        { text: 'No', callback_data: queueCallback('nav_dropbox', 'nav', 0) },
      ]],
    };
    if (chatId) await replyText(env, chatId, `Disconnect "${account.label}"? Its stored files are never deleted, but the account stops serving media until reconnected.`, keyboard);
    return;
  }

  if (parsed.action === 'dbx_disconnect_confirm') {
    const account = await db.prepare('SELECT id, label FROM dropbox_accounts WHERE id = ?').bind(parsed.id).first();
    if (!account) {
      await answerQuery(env, cq.id, 'Not available.');
      return;
    }
    await answerQuery(env, cq.id, 'Disconnecting…');
    const ok = await disconnectAccount(db, account.id);
    if (chatId) await replyText(env, chatId, ok ? `"${account.label}" disconnected.` : 'That account was not found.');
    return;
  }

  await answerQuery(env, cq.id, 'Not available.');
}

function extractChatId(update) {
  const m = update.message || update.channel_post || update.callback_query?.message;
  return m?.chat?.id ?? null;
}
function extractMessageId(update) {
  const m = update.message || update.channel_post || update.callback_query?.message;
  return m?.message_id ?? null;
}

async function markUpdate(db, updateId, status) {
  await db.prepare('UPDATE telegram_updates SET status = ?, processed_at = ? WHERE update_id = ?').bind(status, nowIso(), updateId).run();
}
