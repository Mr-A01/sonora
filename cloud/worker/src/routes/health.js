/**
 * Deployed-worker diagnostics. Runs from the Worker, so results describe real
 * outbound connectivity — not the developer's machine. Never returns secrets.
 */
import { nowIso } from '../lib/ids.js';
import { telegram } from '../services/telegram.js';
import { checkAccount } from '../services/dropbox.js';
import { DEFAULT_METADATA_MODEL, AI_TIMEOUT_MS, classifyAiError } from '../services/ai.js';
import { validateOwnerConfig } from '../services/owner.js';

async function check(name, fn) {
  try {
    const detail = await fn();
    return { name, ok: true, detail, checked_at: nowIso() };
  } catch (err) {
    return { name, ok: false, error: String(err.message || err).slice(0, 300), checked_at: nowIso() };
  }
}

export async function healthReport(env) {
  const checks = [];
  const db = env.DB;

  checks.push(
    await check('d1', async () => {
      const row = await db.prepare('SELECT COUNT(*) AS n FROM tracks').first();
      return { tracks: row?.n ?? 0 };
    })
  );

  checks.push(
    await check('telegram', async () => {
      if (!env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN not configured');
      const me = await telegram.getMe(env);
      const info = await telegram.getWebhookInfo(env);
      return {
        bot_username: me.username,
        webhook_url: info.url || null,
        webhook_pending: info.pending_update_count ?? null,
        webhook_last_error: info.last_error_message || null,
        verified_from_worker: true,
      };
    })
  );

  checks.push(
    await check('workers_ai', async () => {
      if (!env.AI) throw new Error('AI binding not configured');
      const model = env.METADATA_MODEL || DEFAULT_METADATA_MODEL;
      // Bounded probe: the same timeout + classification as metadata
      // cleanup, so a hung, rate-limited, or quota-exhausted model can
      // never hang a health check. Only the classified reason is ever
      // surfaced — never provider error content.
      let out;
      try {
        out = await Promise.race([
          env.AI.run(model, {
            messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
            max_tokens: 8,
          }),
          new Promise((_, reject) =>
            setTimeout(() => reject(Object.assign(new Error('AI probe timed out'), { name: 'AiTimeoutError', code: 'AI_TIMEOUT' })), AI_TIMEOUT_MS)
          ),
        ]);
      } catch (err) {
        throw new Error(`AI probe failed: ${classifyAiError(err)}`);
      }
      const text = out?.choices?.[0]?.message?.content ?? out?.response ?? '';
      return { model, responded: Boolean(String(text).trim()) };
    })
  );

  checks.push(
    await check('dropbox', async () => {
      const { results } = await db
        .prepare('SELECT id, label, enabled FROM dropbox_accounts ORDER BY created_at')
        .all();
      const rows = results || [];
      const statuses = [];
      for (const row of rows) {
        if (!row.enabled) {
          statuses.push({ label: row.label, health: 'disabled', verified: false });
          continue;
        }
        const account = await db.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(row.id).first();
        const result = await checkAccount(db, env, account);
        statuses.push({ label: row.label, health: result.ok ? 'healthy' : 'error', error: result.error || null, verified: result.ok });
      }
      return {
        accounts: rows.length,
        healthy: statuses.filter((s) => s.health === 'healthy').length,
        statuses,
      };
    })
  );

  checks.push(
    await check('queues', async () => {
      if (!env.IMPORT_QUEUE) throw new Error('IMPORT_QUEUE binding not configured');
      const { results } = await db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
      return { bound: true, jobs: Object.fromEntries((results || []).map((r) => [r.status, r.n])) };
    })
  );

  return {
    environment: 'deployed-worker',
    checked_at: nowIso(),
    owner_configured: validateOwnerConfig(env).ok,
    ai_model: env.METADATA_MODEL || DEFAULT_METADATA_MODEL,
    checks,
  };
}

export async function healthz(env) {
  return healthReport(env);
}
