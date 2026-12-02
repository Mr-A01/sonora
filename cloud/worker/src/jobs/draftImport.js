/**
 * Owner draft workflow: download -> analyze -> AI metadata cleanup ->
 * Dropbox -> preview, then explicit approval publishes the track. No
 * step here publishes anything: the track row stays in
 * 'pending'/'processing' (invisible to the manifest) until
 * publishDraft() flips it to 'ready' after an owner approval. No
 * lyrics are extracted, stored, or served; no transcription runs.
 *
 * Idempotency: every step re-checks the draft's durable status first. A
 * redelivered job for a draft already at awaiting_review (or beyond) is a
 * no-op; a failed draft retries at most DRAFT_MAX_ATTEMPTS times, then
 * stays 'failed' and the job is acknowledged so it cannot loop forever.
 */
import { nowIso, dropboxAudioPath, dropboxCoverPath } from '../lib/ids.js';
import { detectAudioExtension, probeDuration, audioContentType as audioType } from '../services/audio.js';
import { readTags, parseFilename } from '../services/tags.js';
import { resolveMetadata, cleanMetadataWithAi } from '../services/metadata.js';
import { uploadFile, pickAccount, checkAccount } from '../services/dropbox.js';
import { beginOperation, completeOperation, failOperation } from '../services/storage.js';
import { telegram } from '../services/telegram.js';
import { getDraft, transitionDraft, updateDraftFields } from '../db/drafts.js';
import {
  buildDraftMetadata,
  parseDraftMetadata,
  buildPreviewText,
  previewKeyboard,
  draftFields,
  sanitizeFailureReason,
} from '../services/drafts.js';
import { recordError } from '../services/errors.js';
import { cleanupTrack } from './cleanup.js';
import { createDraftPreviewUrl } from '../services/preview.js';

export const DRAFT_MAX_ATTEMPTS = 3;

const TERMINAL_FAILURE_NOTICE =
  'The file could not be imported. The draft is marked as failed and nothing was published.';

export class ImportError extends Error {
  constructor(message, { retryable = true, code = 'import_failed' } = {}) {
    super(message);
    this.name = 'ImportError';
    this.retryable = retryable;
    this.code = code;
  }
}

/** Best-effort error recording: a logging failure never fails the job. */
async function logFailure(db, { code, category, stage, trackId, message }) {
  try {
    await recordError(db, { code, category, stage, trackId, message });
  } catch {
    // Logging must never fail the import itself.
  }
}

/** Best-effort Telegram send: a failed notice never fails the job. */
async function notifyOwner(env, chatId, text) {
  if (!chatId) return;
  try {
    await telegram.sendMessage(env, chatId, text);
  } catch (err) {
    console.error(JSON.stringify({ category: 'draft_notify_failed', message: String(err.message).slice(0, 200) }));
  }
}

async function failTrackRow(db, trackId, message) {
  await db
    .prepare(`UPDATE tracks SET status='failed', error=?, updated_at=? WHERE id=? AND status NOT IN ('ready','deleted','deleting')`)
    .bind(String(message).slice(0, 500), nowIso(), trackId)
    .run();
}

/** Terminal failure: draft 'failed', track 'failed', owner told why. No retry. */
async function failDraftTerminal(env, draft, reason, notice) {
  const db = env.DB;
  await transitionDraft(db, draft.id, ['received', 'downloading', 'processing', 'failed'], 'failed', {
    failureReason: reason,
  });
  await failTrackRow(db, draft.id, reason);
  // Best-effort: the one status message, if it exists, now says Failed.
  // No new message is created here — the notice below is the owner's
  // explanation, and creating a second message would be spam.
  await updateDraftProgress(env, draft.id, { label: 'Failed', create: false, reason });
  if (notice) await notifyOwner(env, draft.telegram_chat_id, notice);
  return { ok: true, failed: reason };
}

/**
 * Rate-limited progress: ONE status message per draft, edited on state
 * transitions only (Downloading, Processing metadata, Ready for review,
 * Failed). The message id lives in the draft's metadata_json document
 * as `status_message_id` — no schema change. The message is created on
 * the first transition (downloading); later transitions edit it. Any
 * failure to send or edit is swallowed: progress never fails the job
 * and never falls back to extra messages. Labels map honestly onto
 * real draft states — 'processing' covers the Dropbox upload and the
 * AI metadata cleanup together, with no invented substates, and
 * nothing claims upload or publish until it has succeeded.
 */
async function updateDraftProgress(env, draftId, { label, create = true, reason = null } = {}) {
  const db = env.DB;
  let draft;
  try {
    draft = await getDraft(db, draftId);
  } catch {
    return;
  }
  if (!draft?.telegram_chat_id) return;
  const meta = parseDraftMetadata(draft);
  const text =
    `Import status: ${label}\nFile: ${meta.filename || draft.id}` +
    (reason ? `\n${sanitizeFailureReason(reason)}` : '');
  try {
    if (meta.status_message_id) {
      await telegram.editMessageText(env, draft.telegram_chat_id, meta.status_message_id, text);
    } else if (create) {
      const sent = await telegram.sendMessage(env, draft.telegram_chat_id, text);
      if (sent?.message_id) {
        // Re-read before writing so a concurrent metadata write is not
        // clobbered; the id is the only field added here.
        const fresh = await getDraft(db, draftId);
        if (fresh) {
          const next = { ...parseDraftMetadata(fresh), status_message_id: sent.message_id };
          await updateDraftFields(db, draftId, { metadata_json: JSON.stringify(next) });
        }
      }
    }
  } catch {
    // Best-effort only: progress failures never fail the job.
  }
}

/**
 * Cover bytes for the rich preview, or null. The tag reader already
 * validates artwork (JPEG/PNG magic, readable dimensions, ≤512 KiB);
 * this re-checks size and type defensively so an unvalidated blob can
 * never reach the Telegram API.
 */
function validCoverBytes(cover) {
  if (!cover) return null;
  const bytes = cover.data ?? cover.bytes ?? null;
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 512 * 1024) return null;
  if (cover.mime !== 'image/jpeg' && cover.mime !== 'image/png') return null;
  return { bytes, mime: cover.mime };
}

/**
 * Shared analysis: embedded tags, duration, and deterministic metadata.
 * No AI runs here; callers run cleanMetadataWithAi after this step.
 */
export function analyzeAudio(bytes, ext, source = {}) {
  const extracted = readTags(bytes);
  const id3 = extracted;
  const probed = probeDuration(bytes, ext);
  const duration = Number.isInteger(source.durationSeconds)
    ? source.durationSeconds
    : Number.isInteger(probed)
      ? probed
      : null;
  const resolved = resolveMetadata({
    tags: id3.tags,
    telegram: { title: source.title, artist: source.performer, album: null },
    filename: parseFilename(source.filename),
  });
  return { id3, probed, duration, resolved };
}

/**
 * Shared Dropbox upload: audio is mandatory, cover is optional. Throws
 * ImportError on an audio failure (after recording the failed operation);
 * a failed cover upload is logged and the cover is dropped, never fatal.
 */
export async function uploadAudioAndCover(env, db, { trackId, bytes, ext, cover }) {
  const account = await pickAccount(db, env, bytes.length + (cover ? cover.data.length : 0));
  if (!account) {
    await logFailure(db, {
      code: 'dropbox_upload_failed',
      category: 'dropbox_unavailable',
      stage: 'dropbox',
      trackId,
      message: 'no enabled Dropbox account is configured or has capacity',
    });
    throw new ImportError('Dropbox upload failed: no enabled Dropbox account is configured or has capacity', {
      code: 'dropbox_upload_failed',
    });
  }

  const aPath = dropboxAudioPath(trackId, ext);
  const contentType = audioType(ext);
  await beginOperation(db, {
    trackId,
    provider: 'dropbox',
    objectKey: aPath,
    objectType: 'audio',
    accountId: account.id,
    contentType,
  });
  try {
    await uploadFile(db, env, account, aPath, bytes);
    await completeOperation(db, { trackId, provider: 'dropbox', objectKey: aPath, sizeBytes: bytes.length });
  } catch (err) {
    await failOperation(db, { trackId, provider: 'dropbox', objectKey: aPath, error: err.message });
    await logFailure(db, { code: 'dropbox_upload_failed', category: 'dropbox_upload', stage: 'dropbox', trackId, message: err.message });
    await checkAccount(db, env, account).catch(() => {});
    throw new ImportError(`Dropbox upload failed: ${err.message}`, { code: 'dropbox_upload_failed' });
  }

  let cPath = null;
  let cAccountId = null;
  if (cover) {
    cPath = dropboxCoverPath(trackId, imageExt(cover.mime));
    await beginOperation(db, {
      trackId,
      provider: 'dropbox',
      objectKey: cPath,
      objectType: 'cover',
      accountId: account.id,
      contentType: cover.mime,
    });
    try {
      await uploadFile(db, env, account, cPath, cover.data);
      await completeOperation(db, { trackId, provider: 'dropbox', objectKey: cPath, sizeBytes: cover.data.length });
      cAccountId = account.id;
    } catch (err) {
      await failOperation(db, { trackId, provider: 'dropbox', objectKey: cPath, error: err.message });
      await logFailure(db, { code: 'dropbox_upload_failed', category: 'dropbox_cover', stage: 'dropbox', trackId, message: err.message });
      cPath = null;
    }
  }

  return { account, audioPath: aPath, coverPath: cPath, coverAccountId: cAccountId };
}

function imageExt(mime) {
  if (/png/i.test(mime)) return 'png';
  if (/webp/i.test(mime)) return 'webp';
  return 'jpg';
}

export async function processDraft(env, draftId, meta = {}) {
  const db = env.DB;
  let draft = await getDraft(db, draftId);
  if (!draft) return { ok: true, skipped: 'missing' };
  if (['awaiting_review', 'approved', 'publishing', 'published', 'discarded'].includes(draft.status)) {
    return { ok: true, skipped: draft.status };
  }
  if (draft.status === 'failed') {
    if (draft.attempts >= DRAFT_MAX_ATTEMPTS) return { ok: true, skipped: 'failed' };
    const reset = await transitionDraft(db, draftId, ['failed'], 'received');
    if (!reset.transitioned || !reset.draft) return { ok: true, skipped: 'state_changed' };
    draft = reset.draft;
  }

  try {
    // Step 1: received -> downloading. A redelivery while 'downloading'
    // re-downloads: bytes are never persisted, and the upload step below
    // is idempotent, so re-running is safe.
    const started = await transitionDraft(db, draftId, ['received', 'downloading'], 'downloading');
    if (!started.transitioned) return { ok: true, skipped: 'state_changed' };
    draft = started.draft;
    await updateDraftProgress(env, draftId, { label: 'Downloading' });

    let bytes;
    try {
      const file = await telegram.getFile(env, draft.telegram_file_id);
      bytes = await telegram.downloadFile(env, file.file_path);
    } catch (err) {
      if (err.code === 'file_too_large') {
        await logFailure(db, {
          code: 'telegram_download_failed',
          category: 'telegram_download',
          stage: 'download',
          trackId: draftId,
          message: err.message,
        });
        return failDraftTerminal(
          env,
          draft,
          'file_too_large',
          'This file is larger than about 20 MB, so Telegram cannot deliver it to the bot and it was not downloaded. Telegram itself cannot deliver files over 20 MB.'
        );
      }
      await logFailure(db, {
        code: 'telegram_download_failed',
        category: 'telegram_download',
        stage: 'download',
        trackId: draftId,
        message: err.message,
      });
      throw err;
    }

    const stored = parseDraftMetadata(draft);
    const ext =
      meta.ext && /^(mp3|m4a|ogg|opus|flac|wav)$/.test(meta.ext)
        ? meta.ext
        : detectAudioExtension(stored.mime_type, stored.filename);

    // Step 2: downloading -> processing. Tags, duration, deterministic
    // metadata, then AI cleanup (never fatal, provenance only when the
    // AI actually changed a value).
    const processing = await transitionDraft(db, draftId, ['downloading', 'processing'], 'processing');
    if (!processing.transitioned) return { ok: true, skipped: 'state_changed' };
    draft = processing.draft;
    await updateDraftProgress(env, draftId, { label: 'Processing metadata' });

    const analysis = analyzeAudio(bytes, ext, {
      durationSeconds: stored.duration_seconds ?? null,
      title: stored.telegram_title ?? null,
      performer: stored.telegram_performer ?? null,
      filename: stored.filename ?? null,
    });
    const { id3, duration } = analysis;
    let resolved = analysis.resolved;
    try {
      const cleaned = await cleanMetadataWithAi(env, resolved.values, {
        filename: stored.filename ?? null,
        caption: stored.caption ?? null,
        origin: resolved.origin,
      });
      if (cleaned.skipped) {
        await logFailure(db, {
          code: 'ai_metadata_failed',
          category: 'ai_metadata',
          stage: 'metadata',
          trackId: draftId,
          message: `AI metadata cleanup skipped: ${cleaned.skipped}`,
        });
      }
      resolved = { values: cleaned.values, origin: cleaned.origin };
    } catch (err) {
      await logFailure(db, {
        code: 'ai_metadata_failed',
        category: 'ai_metadata',
        stage: 'metadata',
        trackId: draftId,
        message: err.message,
      });
      // Fall back to the deterministic values; the import continues.
    }

    // Step 3: Dropbox upload (shared core; audio failure throws).
    const uploaded = await uploadAudioAndCover(env, db, { trackId: draftId, bytes, ext, cover: id3.cover });
    await db
      .prepare(
        `UPDATE tracks SET dropbox_account_id=?, dropbox_path=?, dropbox_cover_account_id=?, dropbox_cover_path=?, status='processing', updated_at=? WHERE id=?`
      )
      .bind(uploaded.account.id, uploaded.audioPath, uploaded.coverAccountId, uploaded.coverPath, nowIso(), draftId)
      .run();

    const nextMeta = buildDraftMetadata({
      resolved: resolved.values,
      origin: resolved.origin,
      durationSeconds: duration,
      fileSizeBytes: bytes.length,
      filename: stored.filename ?? null,
      mimeType: stored.mime_type ?? null,
      ext,
      coverPresent: Boolean(id3.cover),
      coverMime: id3.cover?.mime ?? null,
    });
    // Carry the progress message id across the metadata rebuild so the
    // one status message keeps being edited instead of duplicated.
    const fresh = await getDraft(db, draftId);
    if (!fresh || fresh.status !== 'processing') return { ok: true, skipped: 'state_changed' };
    const freshMeta = parseDraftMetadata(fresh);
    if (freshMeta.status_message_id) nextMeta.status_message_id = freshMeta.status_message_id;

    // The preview is sent on the single path into awaiting_review, so
    // it is rendered with that status: the transition below runs only
    // after this send succeeds.
    const previewDraft = { ...fresh, status: 'awaiting_review', metadata_json: JSON.stringify(nextMeta) };
    // Signed preview link for the owner (absolute URLs only: Telegram
    // rejects relative ones, and a missing/invalid origin must never
    // break the preview message itself). Best-effort: without a
    // webhook secret or a valid origin the keyboard stays as before.
    let previewUrl = null;
    try {
      const candidate = await createDraftPreviewUrl(env, fresh, fresh.owner_id);
      if (/^https:\/\//.test(candidate)) previewUrl = candidate;
    } catch (err) {
      console.error(JSON.stringify({ category: 'draft_preview_url_failed', message: String(err.message).slice(0, 200) }));
    }
    // Rich preview: when validated cover bytes exist, the cover is
    // sent as a Telegram photo with the preview text as its caption and
    // the same inline keyboard; otherwise the text preview is sent.
    // The raw audio file is deliberately NOT sent via sendAudio: the
    // audio can be up to 20 MB, and re-buffering it through the Worker
    // for a multipart upload risks memory/time limits, while the signed
    // preview-URL button already gives the owner Range-capable
    // playback of the stored file. A failed photo send falls back to
    // the text preview so the review is never lost.
    const previewText = buildPreviewText(previewDraft);
    const previewKb = previewKeyboard(draftId, { previewUrl, status: 'awaiting_review' });
    const cover = validCoverBytes(id3.cover);
    let sent = null;
    if (cover) {
      try {
        sent = await telegram.sendPhoto(env, draft.telegram_chat_id, cover.bytes, {
          caption: previewText,
          replyMarkup: previewKb,
          filename: cover.mime === 'image/png' ? 'cover.png' : 'cover.jpg',
          mime: cover.mime,
        });
      } catch (err) {
        console.error(JSON.stringify({ category: 'draft_preview_photo_failed', message: String(err.message).slice(0, 200) }));
        sent = null;
      }
    }
    if (!sent) {
      sent = await telegram.sendMessage(env, draft.telegram_chat_id, previewText, { replyMarkup: previewKb });
    }

    // Step 4: processing -> awaiting_review, only after the preview went out.
    const reviewed = await transitionDraft(db, draftId, ['processing'], 'awaiting_review', {
      metadataJson: JSON.stringify(nextMeta),
      previewMessageId: sent?.message_id ?? null,
    });
    if (!reviewed.transitioned) return { ok: true, skipped: 'state_changed' };
    await updateDraftProgress(env, draftId, { label: 'Ready for review', create: false });
    return { ok: true, status: 'awaiting_review' };
  } catch (err) {
    // Retryable failure: record it, count the attempt, and rethrow so the
    // queue's bounded retry/DLQ behavior applies. A non-retryable
    // ImportError is terminal instead.
    const terminal = err instanceof ImportError && !err.retryable;
    await transitionDraft(db, draft.id, ['received', 'downloading', 'processing'], 'failed', {
      failureReason: String(err.message).slice(0, 500),
      incrementAttempts: true,
    });
    await failTrackRow(db, draft.id, err.message);
    await updateDraftProgress(env, draft.id, { label: 'Failed', create: false, reason: err.message });
    if (terminal) {
      await notifyOwner(env, draft.telegram_chat_id, TERMINAL_FAILURE_NOTICE);
      return { ok: true, failed: String(err.message).slice(0, 200) };
    }
    throw err;
  }
}

/** What is still missing before this draft may be published. */
export function publishBlockers(draft) {
  const meta = parseDraftMetadata(draft);
  const fields = draftFields(meta);
  const missing = [];
  if (!fields.title) missing.push('title');
  if (!fields.artist) missing.push('artist');
  if (!Number.isInteger(meta.duration_seconds)) missing.push('duration');
  return missing;
}

/**
 * Publishes a draft after explicit owner approval. Idempotent: a draft
 * already 'published' returns { ok: true, already: true }; a draft stuck
 * in 'approved'/'publishing' resumes the same single UPDATE. The track
 * row becomes 'ready' (and therefore visible in the manifest) only here.
 */
export async function publishDraft(env, draftId) {
  const db = env.DB;
  const draft = await getDraft(db, draftId);
  if (!draft) return { ok: false, error: 'draft_not_found' };
  if (draft.status === 'published') return { ok: true, already: true };
  if (!['awaiting_review', 'approved', 'publishing'].includes(draft.status)) {
    return { ok: false, error: 'invalid_state' };
  }

  const missing = publishBlockers(draft);
  if (missing.length) return { ok: false, error: 'missing_fields', missing };

  const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(draftId).first();
  if (!track || !track.dropbox_path) return { ok: false, error: 'storage_not_ready' };

  const approved = await transitionDraft(db, draftId, ['awaiting_review'], 'approved');
  if (!approved.transitioned && !['approved', 'publishing'].includes(approved.draft?.status)) {
    return { ok: false, error: 'invalid_state' };
  }
  const publishing = await transitionDraft(db, draftId, ['approved'], 'publishing');
  if (!publishing.transitioned && publishing.draft?.status !== 'publishing') {
    return { ok: false, error: 'invalid_state' };
  }

  const meta = parseDraftMetadata(draft);
  const fields = draftFields(meta);
  try {
    // Re-fetch: a concurrent discard may have moved the track to
    // 'deleting'/'deleted' after the earlier read. Never publish over it.
    const current = await db.prepare('SELECT status, dropbox_path FROM tracks WHERE id = ?').bind(draftId).first();
    if (!current || !current.dropbox_path || ['deleted', 'deleting'].includes(current.status)) {
      await transitionDraft(db, draftId, ['publishing'], 'failed', {
        failureReason: 'track was deleted while publishing',
      });
      return { ok: false, error: 'invalid_state' };
    }
    await db
      .prepare(
        `UPDATE tracks SET title=?, artist=?, album=?, year=?, genre=?, duration_seconds=?,
          status='ready', ready_at=?, error=NULL, updated_at=? WHERE id=? AND status NOT IN ('ready','deleted','deleting')`
      )
      .bind(
        fields.title,
        fields.artist,
        fields.album,
        fields.year,
        fields.genre,
        meta.duration_seconds,
        nowIso(),
        nowIso(),
        draftId
      )
      .run();
  } catch (err) {
    await logFailure(db, {
      code: 'track_publish_failed',
      category: 'publish',
      stage: 'publish',
      trackId: draftId,
      message: err.message,
    });
    await transitionDraft(db, draftId, ['publishing'], 'failed', {
      failureReason: String(err.message).slice(0, 500),
    });
    return { ok: false, error: 'publish_failed' };
  }

  const published = await transitionDraft(db, draftId, ['publishing'], 'published');
  if (!published.transitioned) return { ok: false, error: 'invalid_state' };
  return { ok: true, status: 'published' };
}

/**
 * Discards a draft from awaiting_review or failed. The draft is claimed
 * first, so a concurrent approval cannot win after the file deletion
 * starts. Only then are the stored Dropbox objects deleted. If deletion
 * fails, the draft is restored to its previous state so the owner can
 * retry, and the track row stays 'deleting' for the cron retry.
 */
export async function discardDraft(env, draftId) {
  const db = env.DB;
  const draft = await getDraft(db, draftId);
  if (!draft) return { ok: false, error: 'draft_not_found' };
  if (draft.status === 'discarded') return { ok: true, already: true };
  if (!['awaiting_review', 'failed'].includes(draft.status)) return { ok: false, error: 'invalid_state' };
  const previousStatus = draft.status;

  const claimed = await transitionDraft(db, draftId, [previousStatus], 'discarded', {
    pendingEdit: null,
  });
  if (!claimed.transitioned) return { ok: false, error: 'invalid_state' };

  const cleanup = await cleanupTrack(env, draftId);
  if (!cleanup.ok) {
    await transitionDraft(db, draftId, ['discarded'], previousStatus);
    return { ok: false, error: 'cleanup_failed', failures: cleanup.failures || [] };
  }
  return { ok: true, status: 'discarded' };
}
