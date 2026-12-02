/**
 * Telegram Bot API adapter. Runs in the Worker, never in the browser and never
 * as part of the build. Every call surfaces the real provider error.
 */
export class TelegramError extends Error {
  constructor(message, { status = 0, retryAfter = 0, code = 'telegram_error' } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.status = status;
    this.retryAfter = retryAfter;
    this.code = code;
  }
}

/** Bot API getFile download ceiling. Cloudflare does not lift this. */
export const TELEGRAM_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;

function api(env, method) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new TelegramError('TELEGRAM_BOT_TOKEN is not configured', { code: 'not_configured' });
  return `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
}

async function call(env, method, body) {
  let res;
  try {
    res = await fetch(api(env, method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  } catch (err) {
    throw new TelegramError(`telegram network error: ${err.message}`, { code: 'network' });
  }
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok || !payload?.ok) {
    const description = payload?.description || `HTTP ${res.status}`;
    throw new TelegramError(description, {
      status: res.status,
      retryAfter: payload?.parameters?.retry_after || 0,
      code: payload?.error_code ? String(payload.error_code) : 'api_error',
    });
  }
  return payload.result;
}

export const telegram = {
  getMe: (env) => call(env, 'getMe'),
  getChat: (env, chatId) => call(env, 'getChat', { chat_id: chatId }),
  getChatMember: (env, chatId, userId) => call(env, 'getChatMember', { chat_id: chatId, user_id: userId }),
  getWebhookInfo: (env) => call(env, 'getWebhookInfo'),
  /**
   * Owner-facing messages for the draft workflow. Callers must treat these
   * as best-effort: a failed send never fails the webhook or a queue job.
   * No token or update payload is ever logged by these helpers.
   */
  sendMessage: (env, chatId, text, { replyMarkup = null } = {}) =>
    call(env, 'sendMessage', {
      chat_id: chatId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  editMessageText: (env, chatId, messageId, text, { replyMarkup = null } = {}) =>
    call(env, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  editMessageCaption: (env, chatId, messageId, caption, { replyMarkup = null } = {}) =>
    call(env, 'editMessageCaption', {
      chat_id: chatId,
      message_id: messageId,
      caption,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  deleteMessage: (env, chatId, messageId) =>
    call(env, 'deleteMessage', { chat_id: chatId, message_id: messageId }),
  /**
   * Additive: replaces only the inline keyboard of an existing message,
   * leaving its text/caption untouched. Used by inline navigation so a
   * view switch never re-sends content.
   */
  editMessageReplyMarkup: (env, chatId, messageId, replyMarkup) =>
    call(env, 'editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup ?? { inline_keyboard: [] },
    }),
  /**
   * Additive: sends cover-art bytes as a photo with a caption.
   * Multipart/form-data only — the JSON `call` helper cannot carry
   * bytes. Error surfacing matches `call`: a non-ok Bot API response
   * throws TelegramError, so callers can fall back to a text message.
   * No sendAudio method exists by design: see jobs/draftImport.js.
   */
  async sendPhoto(env, chatId, photoBytes, { caption = null, replyMarkup = null, filename = 'cover.jpg', mime = 'image/jpeg' } = {}) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([photoBytes], { type: mime }), filename);
    if (caption) form.append('caption', caption);
    if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
    let res;
    try {
      res = await fetch(api(env, 'sendPhoto'), { method: 'POST', body: form });
    } catch (err) {
      throw new TelegramError(`telegram network error: ${err.message}`, { code: 'network' });
    }
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok || !payload?.ok) {
      const description = payload?.description || `HTTP ${res.status}`;
      throw new TelegramError(description, {
        status: res.status,
        retryAfter: payload?.parameters?.retry_after || 0,
        code: payload?.error_code ? String(payload.error_code) : 'api_error',
      });
    }
    return payload.result;
  },
  answerCallbackQuery: (env, callbackQueryId, text = null) =>
    call(env, 'answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    }),
  setWebhook: (env, url, secret) =>
    call(env, 'setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    }),
  deleteWebhook: (env) => call(env, 'deleteWebhook', { drop_pending_updates: false }),
  async getFile(env, fileId) {
    const file = await call(env, 'getFile', { file_id: fileId });
    if (!file?.file_path) throw new TelegramError('getFile returned no file_path', { code: 'invalid_response' });
    if (typeof file.file_size === 'number' && file.file_size > TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
      throw new TelegramError(`file exceeds Telegram's 20 MB Bot API download limit (${file.file_size} bytes)`, {
        code: 'file_too_large',
      });
    }
    return file;
  },
  async downloadFile(env, filePath, maxBytes = TELEGRAM_DOWNLOAD_LIMIT_BYTES) {
    let res;
    try {
      res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
    } catch (err) {
      throw new TelegramError(`telegram download network error: ${err.message}`, { code: 'network' });
    }
    if (!res.ok) throw new TelegramError(`download failed: HTTP ${res.status}`, { status: res.status });
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new TelegramError('file exceeds download limit', { code: 'file_too_large' });
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length) throw new TelegramError('download returned zero bytes', { code: 'incomplete_download' });
    if (declared && bytes.length < declared) {
      throw new TelegramError(`incomplete download (${bytes.length}/${declared} bytes)`, { code: 'incomplete_download' });
    }
    if (bytes.length > maxBytes) throw new TelegramError('file exceeds download limit', { code: 'file_too_large' });
    return bytes;
  },
};

/** Constant-time-ish comparison for the webhook secret header. */
export function verifyWebhookSecret(env, headerValue) {
  const expected = env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) return false;
  if (!headerValue || headerValue.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= headerValue.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
