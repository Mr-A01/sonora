/**
 * Pure Telegram UI builders: keyboards, pagination, and status/error
 * text rendering. No D1, no network, no secrets — everything here is
 * unit-testable without a Worker environment.
 */
import { secondsToDisplay } from '../lib/ids.js';

export const MAIN_MENU = {
  keyboard: [
    [{ text: '🎵 Library' }, { text: '📥 Import Queue' }],
    [{ text: '☁️ Dropbox' }, { text: '📊 Status' }],
    [{ text: '⚙️ Settings' }, { text: '❓ Help' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

/** Reply-keyboard button labels map onto the command handlers. */
export const MENU_LABEL_COMMANDS = {
  '🎵 Library': '/library',
  '📥 Import Queue': '/queue',
  '☁️ Dropbox': '/dropbox',
  '📊 Status': '/status',
  '⚙️ Settings': '/help',
  '❓ Help': '/help',
};

export const COMMANDS = ['/start', '/help', '/dropbox', '/queue', '/library', '/status', '/errors', '/cancel'];

/**
 * Normalizes owner text to a command: a leading command (with optional
 * arguments), or a reply-keyboard label. Returns { command, arg } or null.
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
  return `${name} — ${draft.status} (attempts: ${draft.attempts ?? 0})`;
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
  'queue_page',
  'queue_review',
  'queue_retry',
  'queue_discard',
  'dbx_verify',
  'dbx_disconnect',
  'dbx_disconnect_confirm',
  'noop',
];

/**
 * Strict parser for the sonoraq namespace. Returns null for anything
 * else — callers answer generically and change nothing.
 */
export function parseQueueCallback(data) {
  if (typeof data !== 'string') return null;
  const parts = data.split(':');
  if (parts.length !== 4 || parts[0] !== 'sonoraq') return null;
  const [, action, id, pageRaw] = parts;
  if (!QUEUE_ACTIONS.includes(action)) return null;
  const page = Number(pageRaw);
  if (!Number.isInteger(page) || page < 0) return null;
  if (!id) return null;
  return { action, id, page };
}

export function libraryKeyboard(tracks, page, totalPages) {
  const rows = tracks.map((t) => [
    { text: libraryRowText(t), callback_data: queueCallback('lib_details', t.id, page) },
    { text: 'Delete', callback_data: queueCallback('lib_delete', t.id, page) },
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: '‹ Prev', callback_data: queueCallback('lib_page', 'library', page - 1) });
  if (page < totalPages - 1) nav.push({ text: 'Next ›', callback_data: queueCallback('lib_page', 'library', page + 1) });
  if (nav.length) rows.push(nav);
  return { inline_keyboard: rows };
}

export function queueKeyboard(drafts, page, totalPages) {
  const rows = drafts.map((d, i) => {
    const n = page * 5 + i + 1;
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
