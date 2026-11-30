/**
 * Import pipeline: download -> probe -> tag -> Dropbox -> lyrics -> ready.
 * Dropbox is the only storage target. Each stage records durable state so a
 * retry only redoes unfinished work. An audio upload failure fails the
 * import closed: the track is never published with a missing file.
 *
 * The analysis and upload stages are shared with the Telegram draft
 * workflow (src/jobs/draftImport.js): analyzeAudio() and
 * uploadAudioAndCover() are the single implementations both paths use, so
 * channel imports and owner drafts agree on tags, duration, metadata
 * precedence, and storage paths.
 */
import { dropboxAudioPath, dropboxCoverPath, nowIso } from '../lib/ids.js';
import { probeDuration, isPreview, audioContentType, PREVIEW_MAX_SECONDS } from '../services/audio.js';
import { readTags, normalizeText, parseFilename } from '../services/tags.js';
import { resolveMetadata, completeMetadataWithAi } from '../services/metadata.js';
import { telegram } from '../services/telegram.js';
import { pickTranscriber } from '../services/transcribe.js';
import { cleanupSegments, lyricSegmentsToText } from '../services/lyrics.js';
import {
  beginOperation,
  completeOperation,
  failOperation,
  allStored,
} from '../services/storage.js';
import { pickAccount, uploadFile, checkAccount } from '../services/dropbox.js';

export function previewThreshold(env) {
  const configured = Number(env.PREVIEW_MAX_SECONDS);
  return Number.isFinite(configured) && configured > 0 ? configured : PREVIEW_MAX_SECONDS;
}

export class ImportError extends Error {
  constructor(message, { retryable = true, code = 'import_failed' } = {}) {
    super(message);
    this.name = 'ImportError';
    this.retryable = retryable;
    this.code = code;
  }
}

function logErrorRow(db, { category, stage, trackId, message }) {
  return db
    .prepare('INSERT INTO error_log (id, category, stage, track_id, message) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), category, stage, trackId, String(message).slice(0, 800))
    .run();
}

/**
 * Shared analysis: embedded tags, duration, and deterministic metadata.
 * No AI runs here; callers that want AI gap-filling (channel imports) do
 * it after this step. Drafts use the resolved values as-is, so no
 * 'ai-suggested' provenance can ever appear spuriously in a preview.
 */
export function analyzeAudio(bytes, ext, source = {}) {
  // readTags dispatches on container magic (ID3/FLAC/M4A/OGG/WAV) and returns
  // the same normalized shape as readId3; the `id3` key is kept so both
  // import paths and embeddedLyrics() keep working unchanged.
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

/** Embedded lyrics only: SYLT wins, plain USLT is preserved verbatim. */
export function embeddedLyrics(id3) {
  if (id3.syncedLyrics && id3.syncedLyrics.length) {
    return {
      source: 'embedded',
      format: 'line',
      text: lyricSegmentsToText(id3.syncedLyrics),
      segments: id3.syncedLyrics,
      model: null,
    };
  }
  if (id3.plainLyrics) {
    return { source: 'embedded', format: 'plain', text: id3.plainLyrics, segments: null, model: null };
  }
  return null;
}

/**
 * Shared Dropbox upload: audio is mandatory, cover is optional. Throws
 * ImportError on an audio failure (after recording the failed operation);
 * a failed cover upload is logged and the cover is dropped, never fatal.
 */
export async function uploadAudioAndCover(env, db, { trackId, bytes, ext, cover }) {
  const account = await pickAccount(db, env, bytes.length + (cover ? cover.data.length : 0));
  if (!account) {
    await logErrorRow(db, {
      category: 'dropbox_unavailable',
      stage: 'dropbox',
      trackId,
      message: 'no enabled Dropbox account is configured or has capacity',
    });
    throw new ImportError('Dropbox upload failed: no enabled Dropbox account is configured or has capacity');
  }

  const aPath = dropboxAudioPath(trackId, ext);
  const contentType = audioContentType(ext);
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
    await logErrorRow(db, { category: 'dropbox_upload', stage: 'dropbox', trackId, message: err.message });
    await checkAccount(db, env, account).catch(() => {});
    throw new ImportError(`Dropbox upload failed: ${err.message}`);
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
      // Artwork is optional; a failed cover upload must not block the audio.
      await logErrorRow(db, { category: 'dropbox_cover', stage: 'dropbox', trackId, message: err.message });
      cPath = null;
    }
  }

  return { account, audioPath: aPath, coverPath: cPath, coverAccountId: cAccountId };
}

export async function importTrack(env, trackId, meta = {}) {
  const db = env.DB;
  const track = await db.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
  if (!track) throw new ImportError('track not found', { retryable: false });
  if (track.status === 'ready') return { ok: true, skipped: 'already_ready' };
  if (track.status === 'deleted' || track.status === 'deleting') return { ok: true, skipped: 'deleted' };

  const source = JSON.parse(track.source_metadata || '{}');

  await db.prepare(`UPDATE tracks SET status='processing', updated_at=? WHERE id=?`).bind(nowIso(), trackId).run();

  // 1. Download (bounded by the Telegram adapter).
  let bytes;
  try {
    const file = await telegram.getFile(env, source.fileId);
    bytes = await telegram.downloadFile(env, file.file_path);
  } catch (err) {
    await logErrorRow(db, { category: 'telegram_download', stage: 'download', trackId, message: err.message });
    await failTrack(db, trackId, err.message, err.code === 'file_too_large' ? 'failed' : 'pending');
    throw new ImportError(err.message, { retryable: err.code !== 'file_too_large' });
  }

  // An unidentified container keeps the 'bin' marker: it is stored as opaque
  // bytes instead of pretending to be MP3.
  const ext = meta.ext && /^(mp3|m4a|ogg|opus|flac|wav)$/.test(meta.ext) ? meta.ext : 'bin';

  // 2. Duration: trusted metadata first, never assumed zero.
  const { id3, duration, resolved } = analyzeAudio(bytes, ext, source);

  if (duration != null && isPreview(duration, previewThreshold(env))) {
    await db
      .prepare(`UPDATE tracks SET status='failed', error=?, updated_at=? WHERE id=?`)
      .bind(`preview_too_short: ${duration}s is at or below ${previewThreshold(env)}s`, nowIso(), trackId)
      .run();
    return { ok: false, rejected: 'preview_too_short' };
  }

  // 3. Metadata: deterministic sources, then the model for gaps only.
  const completed = await completeMetadataWithAi(env, resolved.values, {
    filename: source.filename,
    caption: source.caption,
  });

  // 4. Dropbox uploads (the only storage). Stable paths, independent of titles.
  // No account, or a failed audio upload, fails the import closed.
  let uploaded;
  try {
    uploaded = await uploadAudioAndCover(env, db, { trackId, bytes, ext, cover: id3.cover });
  } catch (err) {
    await failTrack(db, trackId, err.message, 'failed');
    throw err;
  }
  const { account, audioPath: aPath, coverPath: cPath, coverAccountId: cAccountId } = uploaded;

  // 5. Lyrics. Embedded synchronized lyrics win; plain text is not upgraded.
  const lyrics = await resolveLyrics(env, db, { trackId, bytes, id3, filename: source.filename, language: completed.values.language, ext });

  // 6. Publish only when the audio object exists and metadata is usable.
  const stored = await allStored(db, trackId, ['audio']);
  const title = completed.values.title || source.title || null;
  const artist = completed.values.artist || source.performer || null;
  const canPublish = stored && Boolean(title) && Boolean(artist) && duration != null;

  const status = canPublish ? 'ready' : 'needs_review';
  await db
    .prepare(
      `UPDATE tracks SET title=?, artist=?, album=?, year=?, genre=?, language=?, duration_seconds=?,
        dropbox_account_id=?, dropbox_path=?, dropbox_cover_account_id=?, dropbox_cover_path=?, status=?, ready_at=?, error=?, updated_at=?
       WHERE id=?`
    )
    .bind(
      title,
      artist,
      completed.values.album ?? null,
      completed.values.year ?? null,
      completed.values.genre ?? null,
      completed.values.language ?? null,
      duration,
      account.id,
      aPath,
      cAccountId,
      cPath,
      status,
      status === 'ready' ? nowIso() : null,
      canPublish
        ? null
        : `incomplete: ${[
            !stored && 'storage',
            !title && 'title',
            !artist && 'artist',
            duration == null && 'duration_unknown',
          ]
            .filter(Boolean)
            .join(',')}`,
      nowIso(),
      trackId
    )
    .run();

  return { ok: true, status, lyrics: lyrics.kind };
}

async function resolveLyrics(env, db, { trackId, bytes, id3, filename, language, ext }) {
  const embedded = embeddedLyrics(id3);
  if (embedded) {
    await saveLyrics(db, trackId, {
      source: embedded.source,
      format: embedded.format,
      status: 'ready',
      text: embedded.text,
      segments: embedded.segments,
      raw: null,
      model: null,
    });
    return { kind: embedded.format === 'line' ? 'embedded_synced' : 'embedded_plain' };
  }

  // Transcription is the default path; only an explicit opt-out skips it.
  // Embedded SYLT/USLT above are unaffected by this setting.
  if (!transcriptionEnabled(env)) return { kind: 'skipped' };
  // An unidentifiable container is not sent to Whisper: that would burn an AI
  // call on bytes we could not classify. The track is already needs_review.
  if (ext === 'bin') return { kind: 'unsupported_format' };

  let transcription;
  try {
    transcription = await pickTranscriber(env).transcribe(bytes, {
      language: language || undefined,
      filename: `${trackId}.${ext}`,
    });
  } catch (err) {
    await db
      .prepare(
        `INSERT INTO lyrics (track_id, source, format, status, model) VALUES (?, 'generated', 'plain', 'failed', ?)
         ON CONFLICT (track_id) DO UPDATE SET status='failed', model=excluded.model, updated_at=datetime('now')`
      )
      .bind(trackId, `${transcriptionProvider(env)}`)
      .run();
    await db
      .prepare('INSERT INTO error_log (id, category, stage, track_id, message) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), 'transcription', 'lyrics', trackId, String(err.message).slice(0, 500))
      .run();
    return { kind: 'failed' };
  }

  const segments = transcription.segments.length
    ? transcription.segments
    : [{ id: 'seg-0', start: 0, end: 0, text: transcription.text }];

  let cleaned = segments;
  let status = 'ready';
  let format = transcription.segments.length ? 'line' : 'plain';
  let model = `${transcription.provider}:${transcription.model}`;

  if (segments.length && transcription.segments.length) {
    const result = await cleanupSegments(env, segments, { language: language || 'fa' });
    if (result.ok) {
      cleaned = result.segments;
      model += `+${env.CLEANUP_MODEL || '@cf/qwen/qwen3.8-27b'}`;
    } else {
      status = 'needs_review';
    }
  }

  await saveLyrics(db, trackId, {
    source: 'generated',
    format,
    status,
    text: lyricSegmentsToText(cleaned),
    segments: transcribedSegments(cleaned),
    raw: transcription.text,
    model,
  });
  return { kind: transcription.provider };
}

/** Word timings become unreliable after text correction: downgrade to line-level. */
function transcribedSegments(segments) {
  return segments.map((s) => ({
    id: s.id,
    start: s.start,
    end: s.end,
    text: s.text,
  }));
}

function transcriptionProvider(env) {
  return String(env.TRANSCRIPTION_PROVIDER || 'cloudflare') === 'groq' && env.GROQ_API_KEY
    ? 'groq'
    : 'cloudflare';
}

/**
 * `TRANSCRIBE_ON_IMPORT` is opt-out: unset/`true` transcribes, `false` disables
 * automatic transcription only. Embedded lyrics are always extracted first.
 */
export function transcriptionEnabled(env) {
  return String(env.TRANSCRIBE_ON_IMPORT ?? 'true').trim().toLowerCase() !== 'false';
}

export async function saveLyrics(db, trackId, { source, format, status, text, segments, raw, model }) {
  await db
    .prepare(
      `INSERT INTO lyrics (track_id, source, format, status, text, segments, raw_transcript, model, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (track_id) DO UPDATE SET
         source=excluded.source, format=excluded.format, status=excluded.status, text=excluded.text,
         segments=excluded.segments, raw_transcript=excluded.raw_transcript, model=excluded.model,
         updated_at=excluded.updated_at
       WHERE lyrics.manual_override = 0`
    )
    .bind(
      trackId,
      source,
      format,
      status,
      text,
      segments ? JSON.stringify(segments) : null,
      raw,
      model,
      nowIso()
    )
    .run();
}

function imageExt(mime) {
  if (/png/i.test(mime)) return 'png';
  if (/webp/i.test(mime)) return 'webp';
  return 'jpg';
}

async function failTrack(db, trackId, message, status = 'pending') {
  await db
    .prepare('UPDATE tracks SET status=?, error=?, updated_at=? WHERE id=?')
    .bind(status, String(message).slice(0, 500), nowIso(), trackId)
    .run();
}
