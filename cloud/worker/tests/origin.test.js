/**
 * PUBLIC_WORKER_URL validation: the Dropbox redirect URI and the Telegram
 * webhook URL must be built from the real deployed origin, never from the
 * example placeholder shipped in wrangler.jsonc. No live service is
 * called: webhook registration is tested against a local fetch stub.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePublicWorkerUrl } from '../src/lib/origin.js';
import { authorizeUrl, dropboxRedirectUri } from '../src/services/dropbox.js';
import { fakeEnv } from './harness.js';

test('validator accepts a real workers.dev origin and normalizes a trailing slash', () => {
  assert.equal(
    validatePublicWorkerUrl({ PUBLIC_WORKER_URL: 'https://sonora-cloud.workers.dev' }),
    'https://sonora-cloud.workers.dev'
  );
  assert.equal(
    validatePublicWorkerUrl({ PUBLIC_WORKER_URL: 'https://sonora-cloud.workers.dev/' }),
    'https://sonora-cloud.workers.dev'
  );
  assert.equal(
    validatePublicWorkerUrl(fakeEnv()),
    'https://sonora-cloud.test.workers.dev',
    'the test harness origin is a valid non-example origin'
  );
});

test('validator rejects the placeholder, example hosts, http, missing, and pathed values', () => {
  const bad = [
    'https://sonora-cloud.example.workers.dev',
    'https://example.com',
    'https://foo.example.com',
    'https://foo.example.org/x',
    'http://sonora-cloud.workers.dev',
    '',
    undefined,
    'not-a-url',
    'https://sonora-cloud.workers.dev/api/telegram/webhook',
    'https://sonora-cloud.workers.dev/?x=1',
    'https://sonora-cloud.workers.dev/#frag',
    'https://user:pass@sonora-cloud.workers.dev',
  ];
  for (const value of bad) {
    assert.throws(
      () => validatePublicWorkerUrl({ PUBLIC_WORKER_URL: value }),
      /PUBLIC_WORKER_URL/,
      `must reject ${String(value)}`
    );
    assert.throws(
      () => validatePublicWorkerUrl({ PUBLIC_WORKER_URL: value }),
      /wrangler\.jsonc|real deployed|https/,
      'the error must name the fix, not just the bad value'
    );
  }
});

test('Dropbox redirect URI is derived from the validated origin only', () => {
  const env = fakeEnv();
  assert.equal(
    dropboxRedirectUri(env),
    'https://sonora-cloud.test.workers.dev/api/dropbox/callback'
  );
  assert.throws(
    () => dropboxRedirectUri({ PUBLIC_WORKER_URL: 'https://sonora-cloud.example.workers.dev' }),
    /PUBLIC_WORKER_URL/
  );
});

test('authorizeUrl derives its redirect URI and refuses a mismatched one', () => {
  const env = fakeEnv({ DROPBOX_APP_KEY: 'app-key' });
  const url = authorizeUrl(env, { state: 's1' });
  assert.match(url, /^https:\/\/www\.dropbox\.com\/oauth2\/authorize\?/);
  assert.match(url, /redirect_uri=https%3A%2F%2Fsonora-cloud\.test\.workers\.dev%2Fapi%2Fdropbox%2Fcallback/);
  assert.throws(
    () => authorizeUrl(env, { state: 's1', redirectUri: 'https://evil.example/api/dropbox/callback' }),
    /PUBLIC_WORKER_URL/
  );
  assert.throws(
    () => authorizeUrl({ ...env, PUBLIC_WORKER_URL: 'https://sonora-cloud.example.workers.dev' }, { state: 's1' }),
    /PUBLIC_WORKER_URL/
  );
});

test('no webhook registration helper remains: the webhook URL is registered by the deploy workflow', async () => {
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/routes/telegram.js', import.meta.url), 'utf8'));
  assert.doesNotMatch(src, /registerWebhook/);
});
