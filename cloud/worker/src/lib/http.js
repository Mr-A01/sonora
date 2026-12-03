import { nowIso } from './ids.js';

export function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers || {}) },
  });
}

export function fail(status, code, message, extra = {}) {
  return json({ error: { code, message, ...extra } }, { status });
}

/**
 * Origin allowlist. An empty allowlist denies nothing locally but never widens CORS.
 *
 * Opaque origins: WebKitGTK WebViews (the Tauri desktop app on Linux) load
 * from the `tauri://` custom scheme, which WebKit treats as an opaque origin,
 * so cross-origin requests from the app arrive with `Origin: null`. The
 * literal `tauri://localhost` origin is also allowlisted in configuration
 * for engines that send it. Reflecting `null` is safe ONLY for the public,
 * credential-free read endpoints (`/api/manifest.json`, `/api/media/*`),
 * which serve already-public catalog/audio data and take no auth; callers
 * must opt in explicitly per route via `allowOpaqueOrigin`. Credentials are
 * never allowed with a null origin (browsers reject that combination
 * anyway). The webhook, signed-preview, health, and OAuth routes never opt
 * in, so their responses keep the strict allowlist behavior.
 */
export function corsHeaders(request, env, { allowOpaqueOrigin = false } = {}) {
  const origin = request.headers.get('origin');
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (origin && allowed.includes(origin)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type, range',
      'access-control-allow-methods': 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
      vary: 'origin',
    };
  }
  if (allowOpaqueOrigin && origin === 'null') {
    return {
      'access-control-allow-origin': 'null',
      'access-control-allow-headers': 'content-type, range',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      vary: 'origin',
    };
  }
  return {};
}

export function logError(env, category, message, extra = {}) {
  // Structured, secret-free diagnostics. Never pass tokens here.
  console.error(JSON.stringify({ at: nowIso(), category, message: String(message).slice(0, 500), ...extra }));
}
