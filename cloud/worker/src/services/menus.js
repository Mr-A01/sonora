/**
 * Pure Telegram UI builders: keyboards, pagination, and status/error
 * text rendering. No D1, no network, no secrets — everything here is
 * unit-testable without a Worker environment.
 *
 * Navigation is inline-keyboard based: every view is reached through a
 * `sonoraq` nav callback and prefers editing the existing bot message
 * over sending a new one. The old persistent reply keyboard is gone;
 * /start sends a one-off remove_keyboard markup so a cached reply
 * keyboard disappears from owners' clients.
 */
import { secondsToDisplay } from '../lib/ids.js';
import { draftStatusLabel, sanitizeFailureReason } from './drafts.js';

/** Page size for SQL-paginated library and queue views. */
export const PAGE_SIZE = 5;

/**
 * The inline main menu. Sent by /start and re-rendered by the nav_home
 * callback (via message edit). Seven entries, all backed by real views.
 */
export function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🎵 Music Library', callback_data: queueCallback('nav_library', 'nav', 0) },
        { text: '📥 Add Music', callback_data: queueCallback('nav_add_music', 'nav', 0) },
      ],
      [
        { text: '⏳ Import Queue', callback_data: queueCallback('nav_queue', 'nav', 0) },
        { text: '☁️ Dropbox', callback_data: queueCallback('nav_dropbox', 'nav', 0) },
      ],
      [
        { text: '📊 Status', callback_data: queueCallback('nav_status', 'nav', 0) },
        { text: '⚙️ Settings', callback_data: queueCallback('nav_settings', 'nav', 0) },
      ],
      [{ text: '❓ Help', callback_data: queueCallback('nav_help', 'nav', 0) }],
    ],
  };
}

/** Backwards-compatible name for the main menu markup. */
export const MAIN_MENU = mainMenuKeyboard();

/**
 * Sent once, on /start only, so a stale persistent reply keyboard cached
 * by the client is removed. It cannot share a message with the inline
 * menu (Telegram allows one reply_markup per message), so /start sends
 * the welcome text with this markup and the inline menu as its own
 * message.
 */
export const REMOVE_KEYBOARD = { remove_keyboard: true };

/** Reply-keyboard button labels map onto the command handlers. */
export const MENU_LABEL_COMMANDS = {
  '🎵 Library': '/library',
  '📥 Import Queue': '/queue',
  '☁️ Dropbox': '/dropbox',
  '📊 Status': '/status',
  '❓ Help': '/help',
  // The inline menu's labels, in case an owner types or pastes them.
  '🎵 Music Library': '/library',
  '⏳ Import Queue': '/queue',
};

/** Add Music / Settings have no slash command; they are nav-only views. */
export const NAV_ONLY_LABELS = ['📥 Add Music', '⚙️ Settings'];

export const COMMANDS = ['/start', '/help', '/dropbox', '/queue', '/library', '/status', '/errors', '/cancel'];

/**
 * Normalizes owner text to a command: a leading command (with optional
 * arguments), or a reply-keyboard label. Returns { command, arg } or null.
 * Old reply-keyboard labels keep working for owners whose clients still
 * show the cached keyboard.
 */
export function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (MENU_LABEL_COMMANDS[trimmed]) return { command: MENU_LABEL_COMMANDS[trimmed], arg: '' };
  const match = /^(\/[a-zA-Z]+)(?:\s+(.*))?$/.exec(trimmed);
  if (!match) return null;
  const command = match[1].toLowerCase();
  if (!COMMANDS.includes(command)) return null;
  return { command, arg: (match[2] || '').trim() };
}

/** Pure pagination: clamps the page, slices items, reports totals. */
export function paginate(items, page, pageSize) {
  const list = Array.isArray(items) ? items : [];
  const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
  const safePage = Math.min(Math.max(0, Number.isInteger(page) ? page : 0), totalPages - 1);
  return {
    pageItems: list.slice(safePage * pageSize, safePage * pageSize + pageSize),
    page: safePage,
    totalPages,
    total: list.length,
  };
}

/** Total pages for a SQL COUNT, and the clamped page for LIMIT/OFFSET. */
export function pageCount(total, pageSize = PAGE_SIZE) {
  return Math.max(1, Math.ceil(Math.max(0, total) / pageSize));
}

export function clampPage(page, totalPages) {
  if (!Number.isInteger(page) || page < 0) return 0;
  return Math.min(page, Math.max(0, totalPages - 1));
}

export function formatDuration(seconds) {
  return Number.isInteger(seconds) ? secondsToDisplay(seconds) : '?:??';
}

export function libraryRowText(track) {
  return `${track.title || 'Untitled'} — ${track.artist || 'Unknown Artist'} (${formatDuration(track.duration_seconds)})`;
}

export function trackDetailsText(track) {
  return [
    'Track details',
    '',
    `Title: ${track.title || '—'}`,
    `Artist: ${track.artist || '—'}`,
    `Album: ${track.album || '—'}`,
    `Year: ${track.year ?? '—'}`,
    `Genre: ${track.genre || '—'}`,
    `Duration: ${formatDuration(track.duration_seconds)}`,
    `Status: ${track.status || '—'}`,
  ].join('\n');
}

export function queueRowText(draft) {
  const meta = (() => {
    try {
      return JSON.parse(draft.metadata_json || '{}');
    } catch {
      return {};
    }
  })();
  const name = meta.filename || draft.id;
  const label = draftStatusLabel(draft.status);
  const failed = draft.status === 'failed' && draft.failure_reason
    ? ` — ${sanitizeFailureReason(draft.failure_reason)}`
    : '';
  return `${name} — ${label}${failed} (attempts: ${draft.attempts ?? 0})`;
}

/** Queue/library navigation callback data: `sonoraq:{action}:{id}:{page}`. */
export function queueCallback(action, id, page = 0) {
  return `sonoraq:${action}:${id}:${page}`;
}

export const QUEUE_ACTIONS = [
  'lib_page',
  'lib_details',
  'lib_delete',
  'lib_delete_confirm',
  'lib_edit',
  'lib_filter',
  'queue_page',
  'queue_review',
  'queue_retry',
  'queue_discard',
  'dbx_verify',
  'dbx_disconnect',
  'dbx_disconnect_confirm',
  'noop',
  // Inline navigation. `id` is always the literal 'nav' for these.
  'nav_home',
  'nav_library',
  'nav_add_music',
  'nav_queue',
  'nav_dropbox',
  'nav_status',
  'nav_settings',
  'nav_help',
  'settings_refresh',
];

/** Actions that must carry the literal id 'nav'. */
const NAV_ACTIONS = new Set([
  'nav_home',
  'nav_library',
  'nav_add_music',
  'nav_queue',
  'nav_dropbox',
  'nav_status',
  'nav_settings',
  'nav_help',
  'settings_refresh',
]);

/**
 * Strict parser for the sonoraq namespace. Returns null for anything
 * else — callers answer generically and change nothing. Nav actions
 * accept only id 'nav'; lib_filter accepts only 'published'/'drafts';
 * lib_page accepts 'library' (published) or 'drafts'.
 */
export function parseQueueCallback(data) {
  if (typeof data !== 'string') return null;
  const parts = data.split(':');
  if (parts.length !== 4 || parts[0] !== 'sonoraq') return null;
  const [, action, id, pageRaw] = parts;
  if (!QUEUE_ACTIONS.includes(action)) return null;
  const page = Number(pageRaw);
  if (!Number.isInteger(page) || page < 0 || page > 100000) return null;
  if (!id) return null;
  if (NAV_ACTIONS.has(action) && id !== 'nav') return null;
  if (action === 'lib_filter' && !['published', 'drafts'].includes(id)) return null;
  if (action === 'lib_page' && !['library', 'drafts'].includes(id)) return null;
  return { action, id, page };
}

/** Back button returning to the inline main menu. */
export function backToMenuButton() {
  return { text: '◀️ Back', callback_data: queueCallback('nav_home', 'nav', 0) };
}

/** Published / Drafts filter row for the library view. */
export function libraryFilterRow(activeFilter) {
  return [
    {
      text: activeFilter === 'published' ? '✓ Published' : 'Published',
      callback_data: queueCallback('lib_filter', 'published', 0),
    },
    {
      text: activeFilter === 'drafts' ? '✓ Drafts' : 'Drafts',
      callback_data: queueCallback('lib_filter', 'drafts', 0),
    },
  ];
}

export function libraryKeyboard(tracks, page, totalPages, { filter = 'published' } = {}) {
  const rows = tracks.map((t) => [
    { text: libraryRowText(t), callback_data: queueCallback('lib_details', t.id, page) },
    { text: 'Delete', callback_data: queueCallback('lib_delete', t.id, page) },
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: '‹ Prev', callback_data: queueCallback('lib_page', filter === 'drafts' ? 'drafts' : 'library', page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Next ›', callback_data: queueCallback('lib_page', filter === 'drafts' ? 'drafts' : 'library', page + 1) });
  if (nav.length) rows.push(nav);
  rows.push(libraryFilterRow(filter));
  rows.push([backToMenuButton()]);
  return { inline_keyboard: rows };
}

export function queueKeyboard(drafts, page, totalPages, { filterRow = false } = {}) {
  const rows = drafts.map((d, i) => {
    const n = page * PAGE_SIZE + i + 1;
    const buttons = [];
    if (d.status === 'awaiting_review') {
      buttons.push({ text: `Review ${n}`, callback_data: queueCallback('queue_review', d.id, page) });
    }
    if (d.status === 'failed') {
      buttons.push({ text: `Retry ${n}`, callback_data: queueCallback('queue_retry', d.id, page) });
    }
    if (d.status === 'awaiting_review' || d.status === 'failed') {
      buttons.push({ text: `Discard ${n}`, callback_data: queueCallback('queue_discard', d.id, page) });
    }
    return buttons;
  }).filter((r) => r.length);
  const nav = [];
  if (page > 0) nav.push({ text: '‹ Prev', callback_data: queueCallback('queue_page', 'queue', page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Next ›', callback_data: queueCallback('queue_page', 'queue', page + 1) });
  if (nav.length) rows.push(nav);
  if (filterRow) rows.push(libraryFilterRow('drafts'));
  rows.push([backToMenuButton()]);
  return { inline_keyboard: rows };
}

/** Renders a healthReport() result as Telegram text. No secrets, no ids. */
export function renderStatusText(report) {
  const byName = new Map((report?.checks || []).map((c) => [c.name, c]));
  const lines = ['Status', ''];
  const d1 = byName.get('d1');
  lines.push(`Database: ${d1?.ok ? `ok (${d1.detail?.tracks ?? 0} tracks)` : 'unavailable'}`);
  const tg = byName.get('telegram');
  if (tg?.ok) {
    lines.push(`Telegram: ${tg.detail?.bot_username || 'connected'}`);
    lines.push(`Webhook: ${tg.detail?.webhook_url ? 'set' : 'not set'}${tg.detail?.webhook_pending != null ? `, ${tg.detail.webhook_pending} pending` : ''}`);
  } else {
    lines.push('Telegram: unavailable');
  }
  const ai = byName.get('workers_ai');
  lines.push(`Workers AI: ${ai?.detail?.model || 'unknown'} — ${ai?.ok && ai.detail?.responded ? 'responded' : 'unavailable'}`);
  const dbx = byName.get('dropbox');
  if (dbx?.ok) {
    lines.push(`Dropbox: ${dbx.detail?.healthy ?? 0}/${dbx.detail?.accounts ?? 0} accounts healthy`);
  } else {
    lines.push('Dropbox: unavailable');
  }
  const q = byName.get('queues');
  if (q?.ok) {
    const jobs = q.detail?.jobs || {};
    lines.push(`Jobs: ${Object.entries(jobs).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  }
  lines.push(`Owner configured: ${report?.owner_configured ? 'yes' : 'no'}`);
  return lines.join('\n');
}

/**
 * The real Settings view: only live state, only working actions. The
 * owner allowlist is reported as configured yes/no — the ids are never
 * shown. Dropbox health comes from the health report's per-account
 * statuses; the AI model is the centralized constant surfaced by
 * healthReport; storage is Dropbox-only by construction. There are no
 * toggles: every control on the Settings keyboard is wired to a real
 * handler (Re-check, Dropbox shortcuts, Back).
 */
export function renderSettingsText(report) {
  const byName = new Map((report?.checks || []).map((c) => [c.name, c]));
  const lines = ['Settings', ''];
  lines.push(`Owner allowlist: ${report?.owner_configured ? 'configured' : 'not configured'}`);
  const dbx = byName.get('dropbox');
  if (dbx?.ok) {
    const statuses = Array.isArray(dbx.detail?.statuses) ? dbx.detail.statuses : [];
    lines.push(`Dropbox: ${dbx.detail?.healthy ?? 0}/${dbx.detail?.accounts ?? 0} accounts healthy`);
    for (const s of statuses) {
      lines.push(`  ${s.label || 'Dropbox account'}: ${s.health || 'unknown'}`);
    }
    if (!statuses.length && (dbx.detail?.accounts ?? 0) === 0) lines.push('  No Dropbox accounts connected.');
  } else {
    lines.push('Dropbox: unavailable');
  }
  const ai = byName.get('workers_ai');
  const model = report?.ai_model || ai?.detail?.model || 'unknown';
  lines.push(`AI model (metadata cleanup only): ${model}`);
  const q = byName.get('queues');
  if (q?.ok) {
    const jobs = q.detail?.jobs || {};
    const summary = Object.entries(jobs).map(([k, v]) => `${k} ${v}`).join(', ');
    lines.push(`Import queue: ${q.detail?.bound ? 'bound' : 'not bound'}${summary ? ` (${summary})` : ''}`);
  } else {
    lines.push('Import queue: unavailable');
  }
  lines.push('Storage: Dropbox-only');
  return lines.join('\n');
}

/** Renders the last error_log rows + dead-job count as Telegram text. */
export function renderErrorsText(rows, deadCount) {
  const lines = ['Recent errors', ''];
  if (!rows?.length) lines.push('No errors recorded.');
  for (const row of rows || []) {
    const when = row.created_at || '';
    const track = row.track_id ? ` ${String(row.track_id).slice(0, 8)}` : '';
    const message = String(row.message || '').slice(0, 120);
    lines.push(`${when} [${row.code || row.category || 'error'}]${track} ${message}`);
  }
  lines.push('');
  lines.push(`Dead jobs: ${deadCount ?? 0}`);
  return lines.join('\n');
}

/**
 * Add Music instructions. Stateless by design: no awaiting-audio intent
 * is recorded (no migration, no pending_edits abuse). Any audio or
 * audio document sent in this private chat creates a draft whether or
 * not this screen was opened, so these instructions are guidance only
 * and can never go stale or block a direct send.
 */
export const ADD_MUSIC_TEXT =
  'Add music\n\n' +
  'Send an audio file in this private chat and it will become a draft for your review. Nothing is published automatically.\n\n' +
  'Supported formats: MP3, M4A, AAC, OGG, Opus, FLAC, WAV.\n' +
  'Size limit: about 20 MB — Telegram cannot deliver larger files to the bot.\n' +
  'Private chat only: files sent in groups or channels are ignored.\n\n' +
  'Send your audio file now, or /cancel to go back.';
