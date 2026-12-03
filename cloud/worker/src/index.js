import { corsHeaders, fail, json } from './lib/http.js';
import { handleWebhook } from './routes/telegram.js';
import { handleDropboxCallback } from './routes/dropbox.js';
import { getManifest } from './routes/public.js';
import { serveMedia } from './routes/media.js';
import { handleSignedPreview } from './routes/preview.js';
import { healthz } from './routes/health.js';
import { claimJob, finishJob, failJob } from './db/jobs.js';
import { getDraft } from './db/drafts.js';
import { processDraft } from './jobs/draftImport.js';
import { cleanupTrack } from './jobs/cleanup.js';
import { earlierUnfinishedDraft } from './jobs/ordering.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // Public read endpoints only: the Tauri desktop webview is an opaque
    // origin (see corsHeaders), so null-origin handling is opted in here
    // and nowhere else.
    const allowOpaqueOrigin = path === '/api/manifest.json' || path.startsWith('/api/media/');

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env, { allowOpaqueOrigin }) });
    }

    const withCors = (response, opts) => {
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(corsHeaders(request, env, opts))) headers.set(k, v);
      return new Response(response.body, { status: response.status, headers });
    };

    try {
      if (path === '/api/telegram/webhook' && method === 'POST') {
        return await handleWebhook(request, env);
      }

      if (path === '/api/manifest.json' && method === 'GET') {
        return withCors(await getManifest(env), { allowOpaqueOrigin: true });
      }

      const mediaMatch = path.match(/^\/api\/media\/([A-Za-z0-9-]+)(?:\/(cover))?$/);
      if (mediaMatch && (method === 'GET' || method === 'HEAD')) {
        return withCors(await serveMedia(request, env, mediaMatch[1], mediaMatch[2] ? 'cover' : 'audio'), { allowOpaqueOrigin: true });
      }

      // Signed draft preview: HMAC-verified, 1-hour links for the owning
      // Telegram user. No session; the signature is the credential.
      const previewMatch = path.match(/^\/api\/preview\/([A-Za-z0-9-]+)(?:\/(cover))?$/);
      if (previewMatch && (method === 'GET' || method === 'HEAD')) {
        return withCors(await handleSignedPreview(request, env, previewMatch[1], previewMatch[2] ? 'cover' : 'audio'));
      }

      if (path === '/api/health' && method === 'GET') {
        return withCors(json(await healthz(env)));
      }

      if (path === '/api/dropbox/callback' && method === 'GET') {
        return await handleDropboxCallback(request, env);
      }

      return fail(404, 'not_found', 'no such route');
    } catch (err) {
      console.error(JSON.stringify({ category: 'unhandled', path, message: String(err.message).slice(0, 300) }));
      return withCors(fail(500, 'internal_error', 'internal error'));
    }
  },

  /**
   * Queue consumer. Messages carry identifiers only. Every handler is
   * idempotent; failures are recorded in D1 and retried with backoff.
   *
   * Ordering gate: for 'import' jobs carrying a draft_id, the job row
   * is peeked BEFORE claiming. When an earlier unfinished draft from
   * the same owner exists, the message is retried in 60s WITHOUT
   * claiming or failing the job, so no attempt is burned and no error
   * is logged. Legacy import jobs without a draft_id have nothing to
   * process (the channel pipeline is gone) and are finished + acked.
   */
  async queue(batch, env) {
    for (const message of batch.messages) {
      const { jobId, trackId } = message.body || {};
      if (!jobId) {
        message.ack();
        continue;
      }

      // Peek before claiming so the ordering gate never burns a lease.
      const peeked = await env.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(jobId).first();
      if (!peeked) {
        message.ack();
        continue;
      }
      if (peeked.type === 'import') {
        const payload = peeked.payload ? JSON.parse(peeked.payload) : {};
        if (payload.draft_id != null) {
          const draft = await getDraft(env.DB, payload.draft_id);
          if (!draft) {
            await finishJob(env.DB, jobId);
            message.ack();
            continue;
          }
          const blocker = await earlierUnfinishedDraft(env.DB, draft);
          if (blocker) {
            message.retry({ delaySeconds: 60 });
            continue;
          }
        } else {
          // Legacy channel import job: nothing to process.
          await finishJob(env.DB, jobId);
          message.ack();
          continue;
        }
      }

      const job = await claimJob(env.DB, jobId);
      if (!job) {
        // Already finished, leased, or dead — safe to acknowledge.
        message.ack();
        continue;
      }

      try {
        let result = { ok: true };
        if (job.type === 'import') {
          const payload = job.payload ? JSON.parse(job.payload) : {};
          result = await processDraft(env, payload.draft_id, payload);
        } else if (job.type === 'cleanup' || job.type === 'repair') {
          result = await cleanupTrack(env, job.track_id);
        }

        if (result.ok === false && result.failures) {
          const { dead } = await failJob(env.DB, jobId, result.failures.join('; '), 60);
          message.retry({ delaySeconds: dead ? 0 : 60 });
          continue;
        }
        await finishJob(env.DB, jobId);
        message.ack();
      } catch (err) {
        const retryAfter = 30;
        const { dead } = await failJob(env.DB, jobId, err.message, retryAfter);
        if (dead) {
          message.ack();
        } else {
          message.retry({ delaySeconds: retryAfter });
        }
      }
    }
  },

  /** Cron: requeue stuck jobs and retry deletion cleanup. */
  async scheduled(_event, env, ctx) {
    if (!env.IMPORT_QUEUE) return;
    ctx.waitUntil(
      (async () => {
        const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const { results } = await env.DB.prepare(
          `SELECT id, track_id FROM jobs
           WHERE status IN ('queued','failed') AND (lease_until IS NULL OR lease_until < ?)
           LIMIT 20`
        )
          .bind(stale)
          .all();
        for (const job of results || []) {
          await env.IMPORT_QUEUE.send({ jobId: job.id, trackId: job.track_id });
        }
        const pendingDeletes = await env.DB.prepare(`SELECT id FROM tracks WHERE status='deleting' LIMIT 10`).all();
        for (const row of pendingDeletes.results || []) {
          await cleanupTrack(env, row.id).catch(() => {});
        }
      })()
    );
  },
};
