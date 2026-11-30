/**
 * Telegram webhook. Validates the secret token, durably records the update,
 * creates the job, enqueues an ID-only message, and returns 200 immediately.
 * No audio bytes ever enter the Queue payload.
 *
 * Two intake paths share this webhook:
 * - Registered channels (existing behavior): source allowlist in D1,
 *   automatic import, no owner interaction.
 * - Owner DMs (draft workflow): TELEGRAM_OWNER_IDS allowlist, drafts that
 *   wait for an explicit approval in an inline-keyboard preview. Nothing
 *   auto-publishes; callback data is never trusted (the draft is re-fetched
 *   from D1 and ownership + state are re-checked on every callback).
 */
import { json, fail } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { extractAudio, verifyWebhookSecret, telegram, TelegramError } from '../services/telegram.js';
import { validatePublicWorkerUrl } from '../lib/origin.js';
import { enqueueJob } from '../db/jobs.js';
import { detectAudioExtension, PREVIEW_MAX_SECONDS } from '../services/audio.js';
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
} from '../services/drafts.js';
import { publishDraft, discardDraft } from '../jobs/draftImport.js';

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

const GENERIC_REFUSAL = 'This bot is private and does not accept messages from this account.';
const HELP_TEXT =
  'Send an audio file in this chat to create a draft. Drafts wait for your review: approve to publish, or edit metadata or lyrics first. Nothing is published automatically. Files over about 20 MB cannot be delivered by Telegram to the bot.';
const TOO_LARGE_TEXT =
  'This file is larger than about 20 MB, so Telegram cannot deliver it to the bot and it was not downloaded. ' +
  'Upload it in a browser instead: open the admin panel at /admin/ and use the direct upload form there (up to 100 MB). Telegram itself cannot deliver files over 20 MB.';

function previewThreshold(env) {
  const configured = Number(env.PREVIEW_MAX_SECONDS);
  return Number.isFinite(configured) && configured > 0 ? configured : PREVIEW_MAX_SECONDS;
}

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

/** Replaces the preview message; returns false when there is nothing to edit. */
async function editPreviewMessage(env, draft, text, keyboard) {
  if (!draft?.preview_message_id || !draft?.telegram_chat_id) return false;
  try {
    await telegram.editMessageText(env, draft.telegram_chat_id, draft.preview_message_id, text, {
      replyMarkup: keyboard,
    });
    return true;
  } catch (err) {
    console.error(JSON.stringify({ category: 'telegram_edit_failed', message: String(err.message).slice(0, 200) }));
    return false;
  }
}

const EMPTY_KEYBOARD = { inline_keyboard: [] };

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

  // Owner callbacks never touch the channel pipeline.
  if (update.callback_query) {
    await handleCallbackQuery(env, update);
    await markUpdate(db, update.update_id, 'callback_handled');
    return json({ ok: true });
  }

  // Private chats are the draft workflow, never channel ingestion.
  const message = update.message;
  if (message && message.chat?.type === 'private') {
    return handleDirectMessage(env, update, message);
  }

  const audio = extractAudio(update);
  if (!audio) {
    await markUpdate(db, update.update_id, 'ignored');
    return json({ ok: true, ignored: true });
  }

  // Source access is enforced from D1, the authoritative state, before any track
  // row exists. Unknown chats are NOT auto-enrolled: a chat becomes importable
  // only after an administrator registers it via POST /api/admin/sources.
  const source = await findSource(db, audio.chatId);
  if (!source) {
    await markUpdate(db, update.update_id, 'source_unknown');
    return json({ ok: true, ignored: 'source_unknown' });
  }
  if (!source.enabled) {
    await markUpdate(db, update.update_id, 'source_disabled');
    return json({ ok: true, ignored: 'source_disabled' });
  }

  if (audio.fileSize && audio.fileSize > MAX_IMPORT_BYTES) {
    await recordRejection(db, audio, 'file_too_large', `file is ${audio.fileSize} bytes; Telegram Bot API caps downloads at 20 MB`);
    return json({ ok: true, rejected: 'file_too_large' });
  }
  if (audio.durationSeconds != null && audio.durationSeconds <= previewThreshold(env)) {
    await recordRejection(db, audio, 'preview_too_short', `duration ${audio.durationSeconds}s is at or below the ${previewThreshold(env)}s preview threshold`);
    return json({ ok: true, rejected: 'preview_too_short' });
  }

  const ext = detectAudioExtension(audio.mimeType, audio.filename);

  // Ordering is enforced with a durable per-source sequence, not Queue order.
  // The `enabled = 1` predicate is repeated here so a disable that lands between
  // the check above and this UPDATE still cannot start an import.
  const seqRow = await db
    .prepare('UPDATE sources SET last_sequence = last_sequence + 1, updated_at = ? WHERE id = ? AND enabled = 1 RETURNING last_sequence')
    .bind(nowIso(), source.id)
    .first();
  if (!seqRow) {
    await markUpdate(db, update.update_id, 'source_disabled');
    return json({ ok: true, ignored: 'source_disabled' });
  }

  const trackId = crypto.randomUUID();
  let track;
  try {
    track = await db
      .prepare(
        `INSERT INTO tracks (id, source_id, source_sequence, telegram_chat_id, telegram_message_id, status, source_metadata)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)
         RETURNING id`
      )
      .bind(
        trackId,
        source.id,
        seqRow.last_sequence,
        audio.chatId,
        audio.messageId,
        JSON.stringify({
          fileId: audio.fileId,
          fileUniqueId: audio.fileUniqueId,
          durationSeconds: audio.durationSeconds,
          filename: audio.filename,
          mimeType: audio.mimeType,
          title: audio.title,
          performer: audio.performer,
          caption: audio.caption,
        })
      )
      .first();
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      await markUpdate(db, update.update_id, 'duplicate_track');
      return json({ ok: true, duplicate: true });
    }
    throw err;
  }

  const jobId = await enqueueJob(db, {
    type: 'import',
    trackId: track.id,
    payload: { ext },
  });
  await markUpdate(db, update.update_id, 'queued');

  try {
    await env.IMPORT_QUEUE.send({ jobId, trackId: track.id });
  } catch (err) {
    // The job row survives; the repair job re-enqueues anything stuck in 'queued'.
    console.error(JSON.stringify({ category: 'queue_send_failed', jobId, message: String(err.message).slice(0, 200) }));
    return json({ ok: true, queued: false, jobId });
  }
  return json({ ok: true, jobId });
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
    lyrics_present: false,
    lyrics_format: null,
    lyrics_source: null,
    telegram_title: audio.title,
    telegram_performer: audio.performer,
  };

  let draft;
  try {
    draft = await createDraft(db, {
      id: draftId,
      ownerId: fromId,
      fileId: audio.fileId,
      chatId,
      messageId: audio.messageId,
      idempotencyKey: `telegram:${update.update_id}`,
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
    return json({ ok: true, queued: false, jobId, draftId });
  }

  await replyText(
    env,
    chatId,
    `Received "${audio.filename}". Preparing a draft preview for your review — nothing will be published without your approval.`
  );
  return json({ ok: true, jobId, draftId });
}

async function handleOwnerText(env, update, message, fromId, text) {
  const db = env.DB;
  const chatId = message.chat.id;

  if (text.trim() === '/cancel') {
    const pending = await getPendingEditDraft(db, chatId, fromId);
    if (pending) {
      await updateDraftFields(db, pending.id, { pending_edit: null });
      await replyText(env, chatId, 'Editing cancelled.');
      await markUpdate(db, update.update_id, 'edit_cancelled');
      return json({ ok: true, edit: 'cancelled' });
    }
    await replyText(env, chatId, HELP_TEXT);
    await markUpdate(db, update.update_id, 'ignored');
    return json({ ok: true, help: true });
  }

  const pending = await getPendingEditDraft(db, chatId, fromId);
  if (!pending) {
    await replyText(env, chatId, HELP_TEXT);
    await markUpdate(db, update.update_id, 'ignored');
    return json({ ok: true, help: true });
  }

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

  let meta = parseDraftMetadata(pending);
  let lyricsValue = pending.lyrics;
  if (field === 'lyrics') {
    const cleared = check.value === '';
    lyricsValue = cleared ? null : check.value;
    meta = {
      ...meta,
      lyrics_present: !cleared,
      lyrics_format: cleared ? null : 'plain',
      lyrics_source: cleared ? null : 'manual',
      lyrics_segments: null,
    };
  } else {
    meta = applyEditToMetadata(meta, field, check.value);
  }

  await updateDraftFields(db, pending.id, {
    metadata_json: JSON.stringify(meta),
    lyrics: lyricsValue,
    pending_edit: null,
  });
  const updated = await getDraft(db, pending.id);
  const rendered = await editPreviewMessage(env, updated, buildPreviewText(updated), previewKeyboard(updated.id));
  if (!rendered) {
    await replyText(env, chatId, buildPreviewText(updated), previewKeyboard(updated.id));
  }
  await markUpdate(db, update.update_id, 'edit_applied');
  return json({ ok: true, edit: 'applied', draftId: pending.id });
}

/**
 * Callback queries. Callback data is never trusted: the draft is
 * re-fetched from D1, the sender must be on the allowlist AND be the
 * draft's owner, and the draft must be in the state the action needs.
 * Every callback is answered, including forged or stale ones, which get
 * only a generic reply and change nothing.
 */
async function handleCallbackQuery(env, update) {
  const db = env.DB;
  const cq = update.callback_query || {};
  const parsed = parseCallbackData(cq.data);
  if (!parsed) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }
  const userId = cq.from?.id;
  if (!isOwner(env, userId)) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }
  const draft = await getDraft(db, parsed.draftId);
  if (!draft || String(draft.owner_id) !== String(userId)) {
    await answerQuery(env, cq.id, 'Not available.');
    return;
  }

  const chatId = cq.message?.chat?.id ?? draft.telegram_chat_id;

  if (parsed.action === 'approve') {
    if (draft.status === 'published') {
      await answerQuery(env, cq.id, 'Already published.');
      await editPreviewMessage(
        env,
        draft,
        buildPreviewText(draft, { heading: 'Published', footer: 'This track is now in the catalog.' }),
        EMPTY_KEYBOARD
      );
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
    const result = await publishDraft(env, draft.id);
    if (result.ok) {
      await answerQuery(env, cq.id, 'Published.');
      const updated = await getDraft(db, draft.id);
      await editPreviewMessage(
        env,
        updated,
        buildPreviewText(updated, { heading: 'Published', footer: 'This track is now in the catalog.' }),
        EMPTY_KEYBOARD
      );
    } else if (result.error === 'missing_fields') {
      await answerQuery(env, cq.id, `Before approval, fill in: ${result.missing.join(', ')}. Use Edit metadata.`);
    } else {
      await answerQuery(env, cq.id, 'Publishing failed. The draft was not published.');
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
    if (draft.status !== 'awaiting_review') {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    const result = await discardDraft(env, draft.id);
    if (result.ok) {
      await answerQuery(env, cq.id, 'Discarded.');
      const updated = await getDraft(db, draft.id);
      await editPreviewMessage(
        env,
        updated,
        buildPreviewText(updated, { heading: 'Discarded', footer: 'The draft and its stored files were discarded.' }),
        EMPTY_KEYBOARD
      );
    } else {
      await answerQuery(env, cq.id, 'Could not delete the stored files. Please try again.');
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

  if (parsed.action === 'edit_lyrics') {
    if (draft.status !== 'awaiting_review') {
      await answerQuery(env, cq.id, 'This draft is no longer awaiting review.');
      return;
    }
    await updateDraftFields(db, draft.id, { pending_edit: 'lyrics' });
    await answerQuery(env, cq.id, 'Send the new lyrics as a message.');
    await replyText(env, chatId, 'Send the new lyrics as a message. Send /cancel to stop editing.');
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

function extractChatId(update) {  const m = update.message || update.channel_post;
  return m?.chat?.id ?? null;
}
function extractMessageId(update) {
  const m = update.message || update.channel_post;
  return m?.message_id ?? null;
}

async function markUpdate(db, updateId, status) {
  await db.prepare('UPDATE telegram_updates SET status = ?, processed_at = ? WHERE update_id = ?').bind(status, nowIso(), updateId).run();
}

async function findSource(db, chatId) {
  return db.prepare('SELECT * FROM sources WHERE chat_id = ?').bind(chatId).first();
}

/** Idempotent rejection record: repeated updates never re-run work. */
async function recordRejection(db, audio, code, reason) {
  const existing = await db
    .prepare('SELECT id FROM tracks WHERE telegram_chat_id = ? AND telegram_message_id = ?')
    .bind(audio.chatId, audio.messageId)
    .first();
  if (existing) return;
  await db
    .prepare(
      `INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status, error, source_metadata)
       VALUES (?, ?, ?, 'failed', ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      audio.chatId,
      audio.messageId,
      `${code}: ${reason}`,
      JSON.stringify({ fileId: audio.fileId, filename: audio.filename, durationSeconds: audio.durationSeconds })
    )
    .run();
}

export async function registerWebhook(env, workerUrl) {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || secret.length < 16) {
    throw new TelegramError('TELEGRAM_WEBHOOK_SECRET must be at least 16 characters', { code: 'not_configured' });
  }
  // The webhook URL is built only from the validated origin: a
  // placeholder PUBLIC_WORKER_URL fails loudly here instead of
  // registering a webhook that points at an example host.
  let origin;
  try {
    origin = validatePublicWorkerUrl({ PUBLIC_WORKER_URL: workerUrl ?? env.PUBLIC_WORKER_URL });
  } catch (err) {
    throw new TelegramError(err.message, { code: 'not_configured' });
  }
  const url = `${origin}/api/telegram/webhook`;
  await telegram.setWebhook(env, url, secret);
  return url;
}
