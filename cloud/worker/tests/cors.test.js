/**
 * CORS behavior for the Tauri desktop app (Linux/WebKitGTK) and the
 * Tauri Android/Windows apps (system WebViews).
 *
 * The desktop webview loads from the `tauri://` custom scheme, which WebKit
 * treats as an opaque origin: cross-origin requests arrive with
 * `Origin: null`. The Worker must answer those on the public read endpoints
 * (manifest, media) with `Access-Control-Allow-Origin: null` and no
 * credentials, while every other route keeps the strict allowlist. The
 * literal `tauri://localhost` origin stays allowlist-driven via
 * ALLOWED_ORIGINS for engines that send it. Android and Windows WebViews
 * instead send `Origin: http://tauri.localhost` (or the opt-in
 * `https://tauri.localhost`); those origins must be allowlisted exactly,
 * or the app library renders empty while the website works.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { corsHeaders } from '../src/lib/http.js';
import { beginOperation, completeOperation } from '../src/services/storage.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';

function req(url, headers) {
  return new Request(url, { headers });
}

test('corsHeaders echoes an allowlisted origin with credentials', () => {
  const headers = corsHeaders(
    req('https://sonora.test/api/manifest.json', { origin: 'https://mhdlabs.github.io' }),
    { ALLOWED_ORIGINS: 'https://mhdlabs.github.io,https://mr-a01.github.io,tauri://localhost' }
  );
  assert.equal(headers['access-control-allow-origin'], 'https://mhdlabs.github.io');
  assert.equal(headers['access-control-allow-credentials'], 'true');
  assert.equal(headers.vary, 'origin');
});

test('corsHeaders denies a non-allowlisted origin and a missing Origin header', () => {
  const env = { ALLOWED_ORIGINS: 'https://mhdlabs.github.io' };
  assert.deepEqual(corsHeaders(req('https://sonora.test/api/manifest.json', { origin: 'https://evil.example' }), env), {});
  assert.deepEqual(corsHeaders(req('https://sonora.test/api/manifest.json'), env), {});
});

test('corsHeaders denies Origin null by default', () => {
  const headers = corsHeaders(
    req('https://sonora.test/api/manifest.json', { origin: 'null' }),
    { ALLOWED_ORIGINS: 'https://mhdlabs.github.io' }
  );
  assert.deepEqual(headers, {}, 'opaque origins must opt in per route');
});

test('corsHeaders with allowOpaqueOrigin reflects null without credentials and read-only methods', () => {
  const headers = corsHeaders(
    req('https://sonora.test/api/manifest.json', { origin: 'null' }),
    { ALLOWED_ORIGINS: 'https://mhdlabs.github.io' },
    { allowOpaqueOrigin: true }
  );
  assert.equal(headers['access-control-allow-origin'], 'null');
  assert.equal(headers['access-control-allow-credentials'], undefined, 'credentials are never allowed with a null origin');
  assert.match(headers['access-control-allow-headers'] || '', /range/i);
  assert.match(headers['access-control-allow-methods'] || '', /GET/);
  assert.match(headers['access-control-allow-methods'] || '', /HEAD/);
  assert.doesNotMatch(headers['access-control-allow-methods'] || '', /POST|PATCH|DELETE/);
  assert.equal(headers.vary, 'origin');
});

test('corsHeaders echoes the literal Tauri origin when allowlisted', () => {
  const headers = corsHeaders(
    req('https://sonora.test/api/manifest.json', { origin: 'tauri://localhost' }),
    { ALLOWED_ORIGINS: 'https://mhdlabs.github.io,tauri://localhost' }
  );
  assert.equal(headers['access-control-allow-origin'], 'tauri://localhost');
  assert.equal(headers['access-control-allow-credentials'], 'true');
});

test('corsHeaders echoes the Android/WebView tauri.localhost origins when allowlisted', () => {
  /* Tauri v2 serves the app from http://tauri.localhost on Android and
     Windows (https://tauri.localhost is the opt-in variant). Without an
     exact allowlist match the WebView fetch is CORS-blocked and the
     Android library renders empty while the website works. */
  const env = { ALLOWED_ORIGINS: 'https://mhdlabs.github.io,tauri://localhost,http://tauri.localhost,https://tauri.localhost' };
  for (const origin of ['http://tauri.localhost', 'https://tauri.localhost']) {
    const headers = corsHeaders(req('https://sonora.test/api/manifest.json', { origin }), env);
    assert.equal(headers['access-control-allow-origin'], origin);
    assert.equal(headers['access-control-allow-credentials'], 'true');
    assert.equal(headers.vary, 'origin');
  }
});

test('corsHeaders still denies a lookalike tauri.localhost origin', () => {
  const env = { ALLOWED_ORIGINS: 'https://mhdlabs.github.io,http://tauri.localhost' };
  assert.deepEqual(corsHeaders(req('https://sonora.test/api/manifest.json', { origin: 'http://tauri.localhost.evil.example' }), env), {});
  assert.deepEqual(corsHeaders(req('https://sonora.test/api/manifest.json', { origin: 'http://evil-tauri.localhost' }), env), {});
});

test('manifest answers Origin null with ACAO null and no credentials', async () => {
  const res = await worker.fetch(
    req('https://sonora.test/api/manifest.json', { origin: 'null' }),
    fakeEnv()
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'null');
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
});

test('manifest preflight from Origin null succeeds for GET', async () => {
  const res = await worker.fetch(
    new Request('https://sonora.test/api/manifest.json', {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'GET',
      },
    }),
    fakeEnv()
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'null');
});

test('manifest denies a non-allowlisted origin at the route level', async () => {
  const res = await worker.fetch(
    req('https://sonora.test/api/manifest.json', { origin: 'https://evil.example' }),
    fakeEnv()
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('manifest echoes the Android tauri.localhost origin when the env allowlists it', async () => {
  const env = fakeEnv({ ALLOWED_ORIGINS: 'https://mhdlabs.github.io,tauri://localhost,http://tauri.localhost,https://tauri.localhost' });
  const res = await worker.fetch(
    req('https://sonora.test/api/manifest.json', { origin: 'http://tauri.localhost' }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://tauri.localhost');
});

test('manifest echoes the literal Tauri origin when the env allowlists it', async () => {
  const env = fakeEnv({ ALLOWED_ORIGINS: 'https://mhdlabs.github.io,tauri://localhost' });
  const res = await worker.fetch(
    req('https://sonora.test/api/manifest.json', { origin: 'tauri://localhost' }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'tauri://localhost');
});

async function setupMedia() {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const trackId = crypto.randomUUID();
  const audioPath = `/SONORA/audio/${trackId}/original.mp3`;
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, dropbox_account_id, dropbox_path, ready_at)
     VALUES (?, 'T', 'A', 'ready', 200, ?, ?, ?)`
  )
    .bind(trackId, accountId, audioPath, new Date().toISOString())
    .run();
  await beginOperation(env.DB, { trackId, objectKey: audioPath, objectType: 'audio', accountId, contentType: 'audio/mpeg' });
  await completeOperation(env.DB, { trackId, objectKey: audioPath, sizeBytes: 8 });
  const stub = stubExternal({ dropboxStore: new Map([[audioPath, { bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }]]) });
  return { env, trackId, stub };
}

test('media Range requests from Origin null receive ACAO null', async () => {
  const { env, trackId, stub } = await setupMedia();
  try {
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, {
        headers: { origin: 'null', range: 'bytes=0-3' },
      }),
      env
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('access-control-allow-origin'), 'null');
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  } finally {
    stub.restore();
  }
});

test('media preflight from Origin null allows Range', async () => {
  const { env, trackId, stub } = await setupMedia();
  try {
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, {
        method: 'OPTIONS',
        headers: {
          origin: 'null',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'range',
        },
      }),
      env
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), 'null');
    assert.match(res.headers.get('access-control-allow-headers') || '', /range/i);
  } finally {
    stub.restore();
  }
});

test('health keeps the strict allowlist for Origin null', async () => {
  const res = await worker.fetch(
    req('https://sonora.test/api/health', { origin: 'null' }),
    fakeEnv()
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('signed preview keeps the strict allowlist for Origin null', async () => {
  const res = await worker.fetch(
    req(`https://sonora.test/api/preview/${crypto.randomUUID()}`, { origin: 'null' }),
    fakeEnv()
  );
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('webhook preflight from Origin null gets no CORS headers', async () => {
  const res = await worker.fetch(
    new Request('https://sonora.test/api/telegram/webhook', {
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'POST' },
    }),
    fakeEnv()
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});
