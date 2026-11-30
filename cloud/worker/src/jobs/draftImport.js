/**
 * Owner draft workflow: download -> analyze -> Dropbox -> preview, then
 * explicit approval publishes the track. No step here publishes anything:
 * the track row stays in 'pending'/'processing' (invisible to the manifest)
 * until publishDraft() flips it to 'ready' after an owner approval.
 *
 * Idempotency: every step re-checks the draft's durable status first. A
 * redelivered job for a draft already at awaiting_review (or beyond) is a
 * no-op; a failed draft retries at most DRAFT_MAX_ATTEMPTS times, then
 * stays 'failed' and the job is acknowledged so it cannot loop forever.
 * Transcription never runs for drafts: only embedded lyrics are carried
 * into the preview, and only after approval into the lyrics table.
 */
import { nowIso, dropboxCoverPath } from '../lib/ids.js';
import { detectAudioExtension, isPreview } from '../services/audio.js';
import { readTags, parseFilename } from '../services/tags.js';
import { resolveMetadata } from '../services/metadata.js';
import { downloadFile, uploadFile } from '../services/dropbox.js';
import { storedObjectsForTrack, beginOperation, completeOperation, failOperation } from '../services/storage.js';
import { telegram } from '../services/telegram.js';
import { getDraft, transitionDraft, updateDraftFields } from '../db/drafts.js';
import {
  buildDraftMetadata,
  parseDraftMetadata,
  buildPreviewText,
  previewKeyboard,
  draftFields,
} from '../services/drafts.js';
import {
  analyzeAudio,
  uploadAudioAndCover,
  embeddedLyrics,
  saveLyrics,
  previewThreshold,
  ImportError,
} from './import.js';
import { cleanupTrack } from './cleanup.js';
import { createDraftPreviewUrl } from '../services/preview.js';

export const DRAFT_MAX_ATTEMPTS = 3;

const TERMINAL_FAILURE_NOTICE =
  'The file could not be imported. The draft is marked as failed and nothing was published.';

/** Best-effort Telegram send: a failed notice never fails the job. Direct-upload drafts have no chat, so there is nobody to notify. */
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
  if (notice) await notifyOwner(env, draft.telegram_chat_id, notice);
  return { ok: true, failed: reason };
}

/** Head-read ceiling for direct-upload tag extraction: tags live in file headers for the formats handled here. */
export const DIRECT_UPLOAD_HEAD_BYTES = 1024 * 1024;

/** Reads at most `maxBytes` of a Dropbox download, even if the upstream ignores the Range. */
async function downloadHeadBytes(env, account, path, maxBytes) {
  const upstream = await downloadFile(env.DB, env, account, path, { range: `bytes=0-${maxBytes - 1}` });
  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const room = maxBytes - total;
      if (room <= 0) break;
      const take = value.length > room ? value.slice(0, room) : value;
      chunks.push(take);
      total += take.length;
      if (total >= maxBytes) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Reader already closed.
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function coverExt(mime) {
  if (/png/i.test(mime)) return 'png';
  if (/webp/i.test(mime)) return 'webp';
  return 'jpg';
}

/**
 * Direct-upload drafts (source 'direct_upload'): the audio is already
 * in Dropbox, so there is no Telegram download and no preview message
 * to send. Tags and cover are extracted from a bounded 1 MiB head
 * read of the stored file. Duration comes only from header values
 * that live at the start of the file (FLAC STREAMINFO, MP4 mvhd,
 * WAV header, via readTags): MP3 frame-walk and OGG granule durations
 * need the file tail, so they are never probed on a truncated head —
 * an unknown duration stays null and the draft waits for review with
 * its duration missing, rather than carrying a partial-file estimate.
 * MP4 files whose moov atom is at the end likewise yield no tags or
 * duration from the head; metadata then falls back to the filename
 * (and any title/artist the admin supplied), and the draft lands in
 * awaiting_review with duration unknown. Called with the draft in
 * 'downloading' state; returns the same result shape as processDraft.
 */
async function processDirectUploadDraft(env, draft, meta = {}) {
  const db = env.DB;
  const draftId = draft.id;
  const stored = parseDraftMetadata(draft);
  const ext =
    meta.ext && /^(mp3|m4a|ogg|opus|flac|wav)$/.test(meta.ext)
      ? meta.ext
      : detectAudioExtension(stored.mime_type, stored.filename);

  const objects = await storedObjectsForTrack(db, draftId);
  const audioObj = objects.find((o) => o.object_type === 'audio' && o.state === 'stored');
  if (!audioObj?.object_key || !audioObj?.dropbox_account_id) {
    throw new ImportError('direct-upload audio object is not stored', { retryable: false });
  }
  const account = await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(audioObj.dropbox_account_id).first();
  if (!account || !account.enabled) {
    throw new ImportError('Dropbox account for the direct upload is not available', { retryable: false });
  }

  const head = await downloadHeadBytes(env, account, audioObj.object_key, DIRECT_UPLOAD_HEAD_BYTES);
  const id3 = readTags(head);
  const duration = Number.isInteger(id3.durationSeconds)
    ? id3.durationSeconds
    : Number.isInteger(stored.duration_seconds)
      ? stored.duration_seconds
      : null;
  const resolved = resolveMetadata({
    tags: id3.tags,
    telegram: {},
    filename: parseFilename(stored.filename),
    existing: { title: stored.admin_title ?? null, artist: stored.admin_artist ?? null },
  });

  if (duration != null && isPreview(duration, previewThreshold(env))) {
    return failDraftTerminal(
      env,
      draft,
      `preview_too_short: ${duration}s is at or below ${previewThreshold(env)}s`,
      null
    );
  }

  const processing = await transitionDraft(db, draftId, ['downloading', 'processing'], 'processing');
  if (!processing.transitioned) return { ok: true, skipped: 'state_changed' };
  draft = processing.draft;

  // Cover only: the audio is already stored. A failed cover upload is
  // logged and the cover is dropped, never fatal (same rule as the
  // shared upload core).
  let coverPath = null;
  let coverAccountId = null;
  if (id3.cover) {
    const cPath = dropboxCoverPath(draftId, coverExt(id3.cover.mime));
    await beginOperation(db, {
      trackId: draftId,
      objectKey: cPath,
      objectType: 'cover',
      accountId: account.id,
      contentType: id3.cover.mime,
    });
    try {
      await uploadFile(db, env, account, cPath, id3.cover.data);
      await completeOperation(db, { trackId: draftId, objectKey: cPath, sizeBytes: id3.cover.data.length });
      coverPath = cPath;
      coverAccountId = account.id;
    } catch (err) {
      await failOperation(db, { trackId: draftId, objectKey: cPath, error: err.message });
      console.error(JSON.stringify({ category: 'dropbox_cover', message: String(err.message).slice(0, 200) }));
    }
  }

  await db
    .prepare(
      `UPDATE tracks SET dropbox_account_id=?, dropbox_path=?, dropbox_cover_account_id=?, dropbox_cover_path=?, status='processing', updated_at=? WHERE id=?`
    )
    .bind(account.id, audioObj.object_key, coverAccountId, coverPath, nowIso(), draftId)
    .run();

  const embedded = embeddedLyrics(id3);
  const nextMeta = buildDraftMetadata({
    resolved: resolved.values,
    origin: resolved.origin,
    durationSeconds: duration,
    fileSizeBytes: audioObj.size_bytes ?? stored.file_size_bytes ?? null,
    filename: stored.filename ?? null,
    mimeType: stored.mime_type ?? null,
    ext,
    coverPresent: Boolean(id3.cover),
    coverMime: id3.cover?.mime ?? null,
  });
  nextMeta.lyrics_present = Boolean(embedded);
  nextMeta.lyrics_format = embedded?.format ?? null;
  nextMeta.lyrics_source = embedded?.source ?? null;
  nextMeta.lyrics_segments = embedded?.segments ?? null;
  const lyricsText = embedded?.text ?? null;

  // No Telegram preview message exists for admin-owned drafts: the
  // draft is reviewed in the admin panel instead. Re-check state
  // immediately before transitioning, as in the Telegram path.
  const fresh = await getDraft(db, draftId);
  if (!fresh || fresh.status !== 'processing') return { ok: true, skipped: 'state_changed' };

  const reviewed = await transitionDraft(db, draftId, ['processing'], 'awaiting_review', {
    metadataJson: JSON.stringify(nextMeta),
    lyrics: lyricsText,
    previewMessageId: null,
  });
  if (!reviewed.transitioned) return { ok: true, skipped: 'state_changed' };
  return { ok: true, status: 'awaiting_review' };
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

    // Direct-upload drafts skip the Telegram download entirely: their
    // audio is already stored in Dropbox (see processDirectUploadDraft).
    if (draft.source === 'direct_upload') {
      return processDirectUploadDraft(env, draft, meta);
    }

    let bytes;
    try {
      const file = await telegram.getFile(env, draft.telegram_file_id);
      bytes = await telegram.downloadFile(env, file.file_path);
    } catch (err) {
      if (err.code === 'file_too_large') {
        return failDraftTerminal(
          env,
          draft,
          'file_too_large',
          'This file is larger than about 20 MB, so Telegram cannot deliver it to the bot and it was not downloaded. Upload it in a browser instead: open the admin panel at /admin/ and use the direct upload form there (up to 100 MB). Telegram itself cannot deliver files over 20 MB.'
        );
      }
      throw err;
    }

    const stored = parseDraftMetadata(draft);
    const ext =
      meta.ext && /^(mp3|m4a|ogg|opus|flac|wav)$/.test(meta.ext)
        ? meta.ext
        : detectAudioExtension(stored.mime_type, stored.filename);

    // Step 2: downloading -> processing. Tags, duration, deterministic
    // metadata only — no AI completion, so provenance stays honest.
    const processing = await transitionDraft(db, draftId, ['downloading', 'processing'], 'processing');
    if (!processing.transitioned) return { ok: true, skipped: 'state_changed' };
    draft = processing.draft;

    const { id3, duration, resolved } = analyzeAudio(bytes, ext, {
      durationSeconds: stored.duration_seconds ?? null,
      title: stored.telegram_title ?? null,
      performer: stored.telegram_performer ?? null,
      filename: stored.filename ?? null,
    });

    if (duration != null && isPreview(duration, previewThreshold(env))) {
      return failDraftTerminal(
        env,
        draft,
        `preview_too_short: ${duration}s is at or below ${previewThreshold(env)}s`,
        `This audio is ${duration} seconds long, at or below the ${previewThreshold(env)}-second preview threshold, so it cannot be imported.`
      );
    }

    // Step 3: Dropbox upload (shared core; audio failure throws).
    const uploaded = await uploadAudioAndCover(env, db, { trackId: draftId, bytes, ext, cover: id3.cover });
    await db
      .prepare(
        `UPDATE tracks SET dropbox_account_id=?, dropbox_path=?, dropbox_cover_account_id=?, dropbox_cover_path=?, status='processing', updated_at=? WHERE id=?`
      )
      .bind(uploaded.account.id, uploaded.audioPath, uploaded.coverAccountId, uploaded.coverPath, nowIso(), draftId)
      .run();

    // Embedded lyrics only; transcription does not run for drafts.
    const embedded = embeddedLyrics(id3);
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
    nextMeta.lyrics_present = Boolean(embedded);
    nextMeta.lyrics_format = embedded?.format ?? null;
    nextMeta.lyrics_source = embedded?.source ?? null;
    nextMeta.lyrics_segments = embedded?.segments ?? null;
    const lyricsText = embedded?.text ?? null;

    // Re-check state immediately before sending: a concurrent job may
    // already have reached awaiting_review, and the preview must be sent
    // exactly once per draft.
    const fresh = await getDraft(db, draftId);
    if (!fresh || fresh.status !== 'processing') return { ok: true, skipped: 'state_changed' };

    const previewDraft = { ...fresh, metadata_json: JSON.stringify(nextMeta), lyrics: lyricsText };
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
    const sent = await telegram.sendMessage(env, draft.telegram_chat_id, buildPreviewText(previewDraft), {
      replyMarkup: previewKeyboard(draftId, { previewUrl }),
    });

    // Step 4: processing -> awaiting_review, only after the preview went out.
    const reviewed = await transitionDraft(db, draftId, ['processing'], 'awaiting_review', {
      metadataJson: JSON.stringify(nextMeta),
      lyrics: lyricsText,
      previewMessageId: sent?.message_id ?? null,
    });
    if (!reviewed.transitioned) return { ok: true, skipped: 'state_changed' };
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
    if (draft.lyrics) {
      await saveLyrics(db, draftId, {
        source: 'embedded',
        format: meta.lyrics_format === 'line' ? 'line' : 'plain',
        status: 'ready',
        text: draft.lyrics,
        segments: meta.lyrics_segments ?? null,
        raw: null,
        model: null,
      });
    }
  } catch (err) {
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
 * Discards a draft. The draft is claimed first (awaiting_review ->
 * 'discarded'), so a concurrent approval cannot win after the file
 * deletion starts and a published track's files can never be deleted by
 * a discard. Only then are the stored Dropbox objects deleted (reusing
 * the Phase 2 cleanup path). If deletion fails, the draft is restored to
 * awaiting_review so the owner can retry, and the track row stays
 * 'deleting' for the cron retry.
 */
export async function discardDraft(env, draftId) {
  const db = env.DB;
  const draft = await getDraft(db, draftId);
  if (!draft) return { ok: false, error: 'draft_not_found' };
  if (draft.status === 'discarded') return { ok: true, already: true };
  if (draft.status !== 'awaiting_review') return { ok: false, error: 'invalid_state' };

  const claimed = await transitionDraft(db, draftId, ['awaiting_review'], 'discarded', {
    pendingEdit: null,
  });
  if (!claimed.transitioned) return { ok: false, error: 'invalid_state' };

  const cleanup = await cleanupTrack(env, draftId);
  if (!cleanup.ok) {
    // Best-effort restore: the files are still there, so the draft goes
    // back to awaiting review. If the restore itself loses a race, the
    // draft stays 'discarded' while the track stays 'deleting' (the cron
    // still retries the deletion); nothing becomes visible either way.
    await transitionDraft(db, draftId, ['discarded'], 'awaiting_review');
    return { ok: false, error: 'cleanup_failed', failures: cleanup.failures || [] };
  }
  return { ok: true, status: 'discarded' };
}
