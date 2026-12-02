/** Minimal D1 shim over node:sqlite so the worker's SQL is tested for real. */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }
  bind(...params) {
    this.params = params.map((p) => (p === undefined ? null : p));
    return this;
  }
  _run() {
    return this.db.prepare(this.sql).run(...this.params);
  }
  async run() {
    const info = this._run();
    return { meta: { changes: Number(info.changes), last_row_id: info.lastInsertRowid } };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.params);
    return row ?? null;
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.params);
    return { results: rows };
  }
}

export function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = join(here, '..', 'migrations');
  for (const name of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
  }
  return {
    raw: db,
    prepare(sql) {
      return new Statement(db, sql);
    },
  };
}

/** Scriptable AI binding for deterministic tests. */
export function fakeAi({ cleaned = null, fail = false } = {}) {
  // Scriptable AI.run stub for metadata cleanup only. There is no
  // transcription/whisper path anymore; the default returns JSON with
  // no usable metadata fields, so cleanup leaves values unchanged.
  return {
    async run(model, payload) {
      if (fail) throw new Error('AI unavailable');
      if (cleaned !== null) return { choices: [{ message: { content: cleaned } }] };
      return { choices: [{ message: { content: '{}' } }] };
    },
  };
}

export function fakeQueue() {
  const sent = [];
  return { sent, async send(body) { sent.push(body); } };
}

/** A Dropbox account with a valid cached access token (no refresh round-trip). */
export async function seedDropboxAccount(db, overrides = {}) {
  const id = overrides.id || crypto.randomUUID();
  const expires = new Date(Date.now() + 3600_000).toISOString();
  await db
    .prepare(
      `INSERT INTO dropbox_accounts (id, label, refresh_token_enc, refresh_token_iv, access_token, access_expires_at, enabled, health, quota_used, quota_total, folder)
       VALUES (?, ?, 'x', 'y', ?, ?, ?, 'healthy', ?, ?, ?)`
    )
    .bind(
      id,
      overrides.label || 'Test account',
      overrides.accessToken || 'dbx-test-token',
      expires,
      overrides.enabled ?? 1,
      overrides.quotaUsed ?? 0,
      overrides.quotaTotal ?? 1_000_000_000_000,
      overrides.folder || '/SONORA'
    )
    .run();
  return id;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Stubs global fetch for Telegram downloads and the Dropbox API against an
 * in-memory store (Map<path, {bytes}>). Anything else falls through to the
 * real fetch. Returns { restore, requests, store }.
 */
export function stubExternal({
  telegramBytes = null,
  telegramFailDownload = false,
  telegramFailCaption = false,
  dropboxStore = new Map(),
  failDropboxUpload = false,
  failDropboxDelete = false,
  // Upload-session failures (1-based append call index, or finish).
  failUploadSessionAppendAt = null,
  failUploadSessionFinish = false,
  // When true, session chunk bytes are discarded after recording their
  // length/offset (keeps large overflow tests bounded in memory).
  discardSessionBytes = false,
} = {}) {
  const original = globalThis.fetch;
  const requests = [];
  const sessions = new Map();
  let sessionSeq = 0;
  let appendCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const headers = new Headers(init.headers || {});
    let parsedBody = null;
    if (typeof init.body === 'string' && init.body.startsWith('{')) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = null;
      }
    }
    let apiArg = null;
    try {
      apiArg = headers.get('dropbox-api-arg') ? JSON.parse(headers.get('dropbox-api-arg')) : null;
    } catch {
      apiArg = null;
    }
    // Multipart (FormData) Telegram calls: expose the caption as the
    // request body text so tests can assert on photo captions, and
    // record that a photo part was present.
    let formCaption = null;
    let formPhoto = false;
    let formReplyMarkup = null;
    if (init.body && typeof init.body.get === 'function') {
      try {
        const caption = init.body.get('caption');
        if (typeof caption === 'string') formCaption = caption;
        formPhoto = Boolean(init.body.get('photo'));
        const markup = init.body.get('reply_markup');
        if (typeof markup === 'string') {
          try {
            formReplyMarkup = JSON.parse(markup);
          } catch {
            formReplyMarkup = null;
          }
        }
      } catch {
        // A malformed form body is recorded without a caption.
      }
    }
    const chunkLength =
      init.body instanceof Uint8Array
        ? init.body.length
        : init.body instanceof ArrayBuffer
          ? init.body.byteLength
          : null;
    requests.push({
      url: u,
      authorization: headers.get('authorization'),
      range: headers.get('range'),
      apiArg: headers.get('dropbox-api-arg'),
      apiArgParsed: apiArg,
      chunkLength,
      sessionOffset: apiArg?.cursor?.offset ?? null,
      body: parsedBody ?? (formCaption != null || formReplyMarkup != null
        ? { text: formCaption, caption: formCaption, reply_markup: formReplyMarkup }
        : null),
      photo: formPhoto,
    });

    if (u.includes('/deleteMessage')) {
      return jsonResponse({ ok: true, result: true });
    }
    if (u.includes('/editMessageCaption')) {
      if (telegramFailCaption) {
        return jsonResponse({ ok: false, description: 'caption edit failed' }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: parsedBody?.message_id ?? 4242 } });
    }
    if (u.includes('/sendMessage') || u.includes('/editMessageText')) {
      return jsonResponse({ ok: true, result: { message_id: 4242, chat: { id: parsedBody?.chat_id ?? 0 } } });
    }
    // Photo (multipart) and keyboard-only edits: same canned result as
    // sendMessage so preview/status flows stay fully stubbed offline.
    if (u.includes('/sendPhoto')) {
      return jsonResponse({ ok: true, result: { message_id: 4242, chat: { id: 0 } } });
    }
    if (u.includes('/editMessageReplyMarkup')) {
      return jsonResponse({ ok: true, result: { message_id: 4242, chat: { id: parsedBody?.chat_id ?? 0 } } });
    }
    if (u.includes('/answerCallbackQuery')) {
      return jsonResponse({ ok: true, result: true });
    }
    if (u.includes('/getMe')) {
      return jsonResponse({ ok: true, result: { id: 1, username: 'sonora_test_bot' } });
    }
    if (u.includes('/getWebhookInfo')) {
      return jsonResponse({ ok: true, result: { url: 'https://sonora-cloud.test.workers.dev/api/telegram/webhook', pending_update_count: 0, last_error_message: null } });
    }

    if (u.includes('/getFile')) {
      return jsonResponse({ ok: true, result: { file_path: 'voice/file', file_size: telegramBytes?.length ?? 0 } });
    }
    if (u.includes('/file/bot')) {
      if (telegramFailDownload) return new Response('nope', { status: 500 });
      return new Response(telegramBytes, { headers: { 'content-length': String(telegramBytes?.length ?? 0) } });
    }
    if (u.includes('oauth2/token')) {
      return jsonResponse({ access_token: 'dbx-test-token', expires_in: 14400 });
    }
    if (u.includes('/users/get_current_account')) {
      return jsonResponse({ account_id: 'dbid:test-account', email: 'test@example.invalid', name: { display_name: 'Test Account' } });
    }
    if (u.includes('/users/get_space_usage')) {
      return jsonResponse({ used: 0, allocation: { allocated: 1_000_000_000_000 } });
    }
    if (u.includes('/files/get_metadata')) {
      const { path } = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      const entry = dropboxStore.get(path);
      if (!entry) return jsonResponse({ error_summary: 'path/not_found/' }, 409);
      return jsonResponse({ '.tag': 'file', name: path.split('/').pop(), path_lower: path.toLowerCase(), size: entry.bytes.length, content_hash: `hash-${entry.bytes.length}` });
    }
    if (u.includes('/files/upload_session/start')) {
      sessionSeq++;
      const sessionId = `sess-${sessionSeq}`;
      sessions.set(sessionId, { chunks: [], total: 0 });
      return jsonResponse({ session_id: sessionId });
    }
    if (u.includes('/files/upload_session/append_v2')) {
      appendCalls++;
      if (failUploadSessionAppendAt != null && appendCalls === failUploadSessionAppendAt) {
        return new Response('session append failed', { status: 500 });
      }
      const session = sessions.get(apiArg?.cursor?.session_id);
      if (!session) return jsonResponse({ error_summary: 'session/not_found/' }, 409);
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
      session.chunks.push({ offset: apiArg.cursor.offset, length: body.length, bytes: discardSessionBytes ? null : body.slice() });
      session.total += body.length;
      return new Response(null, { status: 204 });
    }
    if (u.includes('/files/upload_session/finish')) {
      if (failUploadSessionFinish) return new Response('session finish failed', { status: 500 });
      const session = sessions.get(apiArg?.cursor?.session_id);
      if (!session) return jsonResponse({ error_summary: 'session/not_found/' }, 409);
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
      const commitPath = apiArg?.commit?.path;
      const total = session.total + body.length;
      let assembled;
      if (discardSessionBytes) {
        assembled = new Uint8Array(total);
      } else {
        assembled = new Uint8Array(total);
        let at = 0;
        for (const chunk of session.chunks) {
          assembled.set(chunk.bytes, at);
          at += chunk.bytes.length;
        }
        assembled.set(body, at);
      }
      dropboxStore.set(commitPath, { bytes: assembled, contentType: 'application/octet-stream' });
      sessions.set(apiArg.cursor.session_id, { ...session, finishedPath: commitPath, finishedTotal: total });
      return jsonResponse({ '.tag': 'file', name: commitPath.split('/').pop(), path_lower: commitPath.toLowerCase(), size: total });
    }
    if (u.includes('/files/upload')) {
      if (failDropboxUpload) return new Response('upload failed', { status: 500 });
      const { path } = JSON.parse(headers.get('dropbox-api-arg') || '{}');
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
      dropboxStore.set(path, { bytes: body.slice(), contentType: headers.get('content-type') });
      return jsonResponse({ '.tag': 'file', name: path.split('/').pop(), path_lower: path.toLowerCase(), size: body.length });
    }
    if (u.includes('/files/download')) {
      const { path } = JSON.parse(headers.get('dropbox-api-arg') || '{}');
      const entry = dropboxStore.get(path);
      if (!entry) return jsonResponse({ error_summary: 'path/not_found/' }, 409);
      const range = headers.get('range');
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        const start = m && m[1] !== '' ? Number(m[1]) : 0;
        const end = m && m[2] !== '' ? Number(m[2]) : entry.bytes.length - 1;
        const slice = entry.bytes.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${entry.bytes.length}`, 'content-length': String(slice.length) },
        });
      }
      return new Response(entry.bytes, { headers: { 'content-length': String(entry.bytes.length) } });
    }
    if (u.includes('/files/delete_v2')) {
      if (failDropboxDelete) return new Response('delete failed', { status: 500 });
      const { path } = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      dropboxStore.delete(path);
      return jsonResponse({ metadata: { '.tag': 'file', path_lower: path.toLowerCase() } });
    }
    return original(url, init);
  };
  return { store: dropboxStore, requests, sessions, restore: () => { globalThis.fetch = original; } };
}

export function fakeEnv(overrides = {}) {
  return {
    DB: createTestDb(),
    AI: fakeAi(),
    IMPORT_QUEUE: fakeQueue(),
    TOKEN_ENCRYPTION_KEY: 'test-encryption-key-please-rotate',
    ALLOWED_ORIGINS: 'https://mhdlabs.github.io',
    PUBLIC_WORKER_URL: 'https://sonora-cloud.test.workers.dev',
    TELEGRAM_BOT_TOKEN: '123456:test-bot-token',
    TELEGRAM_WEBHOOK_SECRET: 'secret-token-abcdefghijklmnop',
    ...overrides,
  };
}
