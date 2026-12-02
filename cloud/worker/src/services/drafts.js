/**
 * Draft preview rendering, callback parsing, and owner-edit validation.
 * Pure functions over draft rows: no D1, no network, no secrets.
 *
 * Provenance labels are facts about where a value came from, and only the
 * four labels below may ever appear. 'ai-suggested' appears only when the
 * AI metadata cleanup actually changed or suggested a value. Callback
 * data carries ids and actions only —
 * never metadata values — and is always re-validated against D1 by the
 * caller before anything changes.
 */
import { normalizeText } from './tags.js';
import { secondsToDisplay } from '../lib/ids.js';

export const DRAFT_FIELDS = ['title', 'artist', 'album', 'year', 'genre'];

/** Friendly labels for draft states, used in queue rows and previews. */
export const DRAFT_STATUS_LABELS = {
  received: 'Received',
  downloading: 'Downloading',
  processing: 'Processing metadata',
  awaiting_review: 'Ready for review',
  approved: 'Approved',
  publishing: 'Publishing',
  published: 'Published',
  failed: 'Failed',
  discarded: 'Discarded',
};

export function draftStatusLabel(status) {
  return DRAFT_STATUS_LABELS[status] || String(status || 'unknown');
}

/**
 * Sanitizes a stored failure reason for display: single line, no
 * control characters, truncated. Never used to expose paths or tokens —
 * stored reasons are already generic, and this keeps them that way.
 */
export function sanitizeFailureReason(reason) {
  return String(reason || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export const FIELD_LABELS = {
  title: 'Title',
  artist: 'Artist',
  album: 'Album',
  year: 'Year',
  genre: 'Genre',
};

/**
 * Provenance labels, exactly as shown to the owner. 'extracted' covers both
 * embedded tags and Telegram's own audio metadata (both arrive with the
 * file); 'filename-derived' covers values parsed from the file name.
 */
export const PROVENANCE_LABELS = ['extracted', 'filename-derived', 'ai-suggested', 'user-confirmed'];

/** Maps resolveMetadata() origins onto the four provenance labels. */
export function provenanceFromOrigin(origin) {
  if (origin === 'tag' || origin === 'telegram') return 'extracted';
  if (origin === 'filename') return 'filename-derived';
  if (origin === 'manual') return 'user-confirmed';
  if (origin === 'ai') return 'ai-suggested';
  return null;
}

/** Builds the draft metadata document stored in drafts.metadata_json. */
export function buildDraftMetadata({ resolved, origin, durationSeconds, fileSizeBytes, filename, mimeType, ext, coverPresent, coverMime }) {
  const fields = {};
  for (const field of DRAFT_FIELDS) {
    const value = resolved?.[field] ?? null;
    if (value == null || value === '') continue;
    const provenance = provenanceFromOrigin(origin?.[field]);
    fields[field] = { value, provenance: provenance || 'extracted' };
  }
  return {
    fields,
    duration_seconds: durationSeconds ?? null,
    file_size_bytes: fileSizeBytes ?? null,
    filename: filename ?? null,
    mime_type: mimeType ?? null,
    ext: ext ?? null,
    cover_present: Boolean(coverPresent),
    cover_mime: coverMime ?? null,
  };
}

export function parseDraftMetadata(draft) {
  try {
    const parsed = JSON.parse(draft?.metadata_json || '{}');
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // A corrupt row degrades to an empty preview, never a crash.
  }
  return { fields: {} };
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes == null || bytes < 0) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fieldLine(label, entry) {
  if (!entry || entry.value == null || entry.value === '') return `${label}: —`;
  const provenance = PROVENANCE_LABELS.includes(entry.provenance) ? ` (${entry.provenance})` : '';
  return `${label}: ${entry.value}${provenance}`;
}

/** The single preview message sent when a draft reaches awaiting_review. */
export function buildPreviewText(draft, { heading = 'Draft preview — awaiting your review', footer = 'Approve to publish, or edit first. Nothing is published automatically.' } = {}) {
  const meta = parseDraftMetadata(draft);
  const fields = meta.fields || {};
  const lines = [
    heading,
    '',
    fieldLine('Title', fields.title),
    fieldLine('Artist', fields.artist),
    fieldLine('Album', fields.album),
    fieldLine('Year', fields.year),
    fieldLine('Genre', fields.genre),
    `Duration: ${Number.isInteger(meta.duration_seconds) ? secondsToDisplay(meta.duration_seconds) : 'unknown'}`,
    `File size: ${formatFileSize(meta.file_size_bytes)}`,
    `Format: ${meta.ext ? String(meta.ext).toUpperCase() : meta.mime_type || 'unknown'}`,
    `Cover: ${meta.cover_present ? 'present' : 'absent'}`,
    `Status: ${draftStatusLabel(draft?.status)}`,
  ];
  if (draft?.status === 'failed' && draft?.failure_reason) {
    lines.push(`Failure: ${sanitizeFailureReason(draft.failure_reason)}`);
  }
  lines.push('', footer);
  return lines.join('\n');
}

export function previewKeyboard(draftId, { previewUrl = null, status = 'awaiting_review', backCallback = null } = {}) {
  // A failed draft offers Retry/Discard only — Approve/Edit make no
  // sense until the import succeeds. All other states use the review
  // rows; callers pass the draft's real status.
  const rows = status === 'failed'
    ? [
        [{ text: '🔄 Retry', callback_data: `sonora:${draftId}:retry` }],
        [{ text: '🗑 Discard', callback_data: `sonora:${draftId}:discard` }],
      ]
    : [
        [{ text: '✅ Publish', callback_data: `sonora:${draftId}:approve` }],
        [{ text: '✏️ Edit metadata', callback_data: `sonora:${draftId}:edit_meta` }],
        [{ text: '🗑 Discard', callback_data: `sonora:${draftId}:discard` }],
      ];
  // Additive: an absolute signed preview URL lets the owner listen to
  // the stored draft audio before approving. Callers that cannot
  // produce an absolute URL pass none and the keyboard is unchanged.
  if (previewUrl) rows.push([{ text: 'Preview audio', url: previewUrl }]);
  if (backCallback) rows.push([{ text: '◀️ Back', callback_data: backCallback }]);
  return { inline_keyboard: rows };
}

export function fieldKeyboard(draftId) {
  return {
    inline_keyboard: [
      DRAFT_FIELDS.map((field) => ({ text: FIELD_LABELS[field], callback_data: `sonora:${draftId}:edit_field:${field}` })),
      [{ text: 'Cancel', callback_data: `sonora:${draftId}:cancel_edit` }],
    ],
  };
}

const CALLBACK_ACTIONS = ['approve', 'edit_meta', 'discard', 'edit_field', 'cancel_edit', 'edit_track', 'retry'];

/**
 * Parses `sonora:{draft_id}:{action}` (plus `:field` for edit_field).
 * Returns null for anything else — callers treat that as an unknown
 * callback and change nothing. The draft id is never trusted: the caller
 * re-fetches the draft from D1 and checks ownership and state.
 */
export function parseCallbackData(data) {
  if (typeof data !== 'string') return null;
  const parts = data.split(':');
  if (parts.length < 3 || parts[0] !== 'sonora') return null;
  const [, draftId, action, field] = parts;
  if (!draftId || !CALLBACK_ACTIONS.includes(action)) return null;
  if (action === 'edit_field' || action === 'edit_track') {
    if (!DRAFT_FIELDS.includes(field) || parts.length !== 4) return null;
    return { draftId, action, field };
  }
  if (parts.length !== 3) return null;
  return { draftId, action, field: null };
}

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Validates one owner edit reply. Returns { ok: true, value } or
 * { ok: false, error }. Values are NFC-normalized; Persian text is
 * preserved exactly. An empty year clears the field (value null).
 */
export function validateEdit(field, rawValue) {
  if (typeof rawValue !== 'string') return { ok: false, error: 'send a text value' };
  if (CONTROL_CHARS.test(rawValue)) {
    return { ok: false, error: 'the value contains control characters; send plain text' };
  }
  if (field === 'year') {
    const trimmed = rawValue.normalize('NFC').trim();
    if (trimmed === '') return { ok: true, value: null };
    if (!/^\d{4}$/.test(trimmed)) {
      return { ok: false, error: 'year must be a 4-digit number between 1900 and 2100, or empty to clear it' };
    }
    const year = Number(trimmed);
    if (year < 1900 || year > 2100) {
      return { ok: false, error: 'year must be between 1900 and 2100, or empty to clear it' };
    }
    return { ok: true, value: year };
  }
  if (field === 'genre') {
    const value = normalizeText(rawValue);
    if (!value) return { ok: false, error: 'genre must be 1 to 80 characters' };
    if ([...value].length > 80) return { ok: false, error: 'genre must be at most 80 characters' };
    return { ok: true, value };
  }
  if (['title', 'artist', 'album'].includes(field)) {
    const value = normalizeText(rawValue);
    if (!value) return { ok: false, error: `${FIELD_LABELS[field].toLowerCase()} must be 1 to 200 characters` };
    if ([...value].length > 200) {
      return { ok: false, error: `${FIELD_LABELS[field].toLowerCase()} must be at most 200 characters` };
    }
    return { ok: true, value };
  }
  return { ok: false, error: 'unknown field' };
}

/** Applies a validated edit to the parsed metadata document. */
export function applyEditToMetadata(meta, field, value) {
  const next = { ...meta, fields: { ...(meta.fields || {}) } };
  if (value == null) {
    delete next.fields[field];
  } else {
    next.fields[field] = { value, provenance: 'user-confirmed' };
  }
  return next;
}

export function draftFields(meta) {
  const out = {};
  for (const field of DRAFT_FIELDS) {
    const entry = meta?.fields?.[field];
    out[field] = entry?.value ?? null;
  }
  return out;
}
