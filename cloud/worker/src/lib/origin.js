/**
 * PUBLIC_WORKER_URL validation.
 *
 * The deployed origin is needed to build two URLs that must point at the
 * real Worker: the Dropbox OAuth redirect URI and the Telegram webhook
 * URL. Building either from the example placeholder shipped in
 * wrangler.jsonc (or from an http URL, or a URL with a path) would
 * silently register a wrong destination, so both call sites validate
 * first and fail loudly instead. The placeholder value itself is left
 * in wrangler.jsonc: the operator sets the real origin after the first
 * deploy (see docs/OPERATIONS.md §5).
 *
 * The manifest origin prefix (src/routes/public.js) deliberately does
 * not go through this validator: it only prefixes media paths, and a
 * placeholder there is visible in the catalog rather than silently
 * mis-registering an OAuth/webhook destination.
 */
export function validatePublicWorkerUrl(env) {
  const raw = String(env?.PUBLIC_WORKER_URL ?? '').trim();
  const fix =
    'Set PUBLIC_WORKER_URL in wrangler.jsonc to the real deployed Worker origin ' +
    '(an https URL with no path, query, or fragment, taken from the deploy output), then redeploy.';
  if (!raw) {
    throw new Error(`PUBLIC_WORKER_URL is not set. ${fix}`);
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`PUBLIC_WORKER_URL is not a valid URL: ${raw}. ${fix}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`PUBLIC_WORKER_URL must use https, got ${url.protocol}. ${fix}`);
  }
  if (url.username || url.password) {
    throw new Error(`PUBLIC_WORKER_URL must not contain credentials. ${fix}`);
  }
  const host = url.hostname;
  if (!host) {
    throw new Error(`PUBLIC_WORKER_URL has no host. ${fix}`);
  }
  // Any `example` label in the host means a placeholder/example origin:
  // `example.com`, `*.example.com`, `sonora-cloud.example.workers.dev`.
  if (host.split('.').includes('example')) {
    throw new Error(`PUBLIC_WORKER_URL is a placeholder/example origin (${host}). ${fix}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`PUBLIC_WORKER_URL must be an origin only, with no path, query, or fragment (got ${raw}). ${fix}`);
  }
  return url.origin;
}
