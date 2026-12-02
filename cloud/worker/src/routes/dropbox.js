/**
 * Dropbox OAuth callback for the Telegram connect flow.
 * GET /api/dropbox/callback?code=...&state=...
 *
 * The OAuth state row is single-use (deleted before any exchange) and
 * expires after 10 minutes. Responses are minimal plain text with no
 * tokens; the initiating owner is notified in Telegram on a
 * best-effort basis, and a notification failure never fails the
 * callback response.
 */
import { exchangeCode, storeAccount, dropboxRedirectUri } from '../services/dropbox.js';
import { telegram } from '../services/telegram.js';

function textResponse(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function notifyOwner(env, chatId, text) {
  if (!chatId) return;
  try {
    await telegram.sendMessage(env, chatId, text);
  } catch {
    // Best-effort only.
  }
}

export async function handleDropboxCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return textResponse(400, 'Missing code or state.');

  const row = await env.DB.prepare('SELECT * FROM oauth_states WHERE state = ?').bind(state).first();
  if (!row) return textResponse(400, 'Unknown OAuth state.');
  // Consume single-use state first: a replayed callback must fail even
  // if the exchange below fails.
  await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run();
  if (Date.parse(row.expires_at) <= Date.now()) {
    await notifyOwner(env, row.chat_id, 'The Dropbox connection link expired. Use /dropbox to try again.');
    return textResponse(400, 'OAuth state expired.');
  }

  let redirectUri;
  try {
    redirectUri = dropboxRedirectUri(env);
  } catch (err) {
    return textResponse(503, err.message);
  }

  let token;
  try {
    token = await exchangeCode(env, code, redirectUri);
  } catch {
    await notifyOwner(env, row.chat_id, 'Dropbox connection failed. Use /dropbox to try again.');
    return textResponse(400, 'Dropbox authorization failed.');
  }
  if (!token.refresh_token) {
    await notifyOwner(env, row.chat_id, 'Dropbox did not return a refresh token. Use /dropbox to try again.');
    return textResponse(400, 'Dropbox did not return a refresh token.');
  }
  await storeAccount(env.DB, env, { label: token.account_id || 'Dropbox account', refreshToken: token.refresh_token });
  await notifyOwner(env, row.chat_id, 'Dropbox connected. Use /dropbox to check its status.');
  return textResponse(200, 'Dropbox connected. You can close this window.');
}
