/**
 * Config contract checks that do not need a running server.
 * Guards the things a path refactor can silently break.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDir = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Strips // comments so the jsonc config can be parsed without a dependency. */
function readConfig() {
  const raw = readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');
  return JSON.parse(raw);
}

test('no web admin: no assets binding and no admin SPA files', () => {
  const config = readConfig();
  assert.equal(config.assets, undefined, 'the assets binding must be removed with the web admin');
  assert.ok(!existsSync(join(workerDir, 'public', 'admin')), 'public/admin must not exist');
  assert.deepEqual(Object.keys(config.vars || {}).sort(), ['ALLOWED_ORIGINS', 'PUBLIC_WORKER_URL'], 'only the two public vars remain');
});

test('CORS allows both fork and upstream GitHub Pages origins plus the Tauri desktop and Android origins', () => {
  const config = readConfig();
  const allowed = String(config.vars?.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim());
  assert.ok(allowed.includes('https://mhdlabs.github.io'));
  assert.ok(allowed.includes('https://mr-a01.github.io'));
  assert.ok(allowed.includes('tauri://localhost'), 'the desktop webview origin must be allowlisted for engines that send it literally');
  assert.ok(allowed.includes('http://tauri.localhost'), 'the Android/Windows WebView origin must be allowlisted or the app library renders empty');
  assert.ok(allowed.includes('https://tauri.localhost'), 'the opt-in https WebView origin must be allowlisted alongside the http variant');
});

test('migration 0005 adds ordering, pending edits, OAuth columns and error codes', () => {
  assert.ok(existsSync(join(workerDir, 'migrations', '0005_telegram_only.sql')));
  const sql = readFileSync(join(workerDir, 'migrations', '0005_telegram_only.sql'), 'utf8');
  assert.match(sql, /owner_sequences/);
  assert.match(sql, /pending_edits/);
  assert.match(sql, /owner_sequence/);
  assert.match(sql, /ADD COLUMN code TEXT/);
  assert.doesNotMatch(sql, /DROP TABLE/);
});

test('worker entrypoint and migrations exist', () => {
  const config = readConfig();
  assert.equal(config.main, 'src/index.js');
  assert.ok(existsSync(join(workerDir, config.main)));
  assert.equal(config.d1_databases?.[0]?.migrations_dir, 'migrations');
  assert.ok(existsSync(join(workerDir, 'migrations', '0001_init.sql')));
});

test('queue consumer and DLQ stay configured', () => {
  const config = readConfig();
  const consumer = config.queues?.consumers?.[0];
  assert.equal(consumer?.queue, 'sonora-import');
  assert.ok(consumer?.dead_letter_queue, 'a dead letter queue must be configured');
});

test('storage is Dropbox-only: no R2 binding, no storage URL var, real D1 id', () => {
  const config = readConfig();
  assert.equal(config.r2_buckets, undefined, 'the R2 binding must be removed');
  assert.match(
    config.d1_databases?.[0]?.database_id || '',
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'a valid Cloudflare D1 database UUID must be configured',
  );
  assert.equal(config.d1_databases?.[0]?.database_name, 'sonora-cloud');
  assert.equal(config.vars?.MEDIA_BASE_URL, undefined, 'MEDIA_BASE_URL must be removed');
  for (const key of Object.keys(config.vars || {})) {
    assert.ok(!/r2/i.test(key), `no R2-related var may remain: ${key}`);
  }
  const raw = readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8');
  assert.ok(!raw.includes('sonora-media'), 'the R2 bucket name must not remain in config');
});

test('Dropbox-only migration exists and restricts the provider CHECK', () => {
  assert.ok(existsSync(join(workerDir, 'migrations', '0002_dropbox_only.sql')));
  const sql = readFileSync(join(workerDir, 'migrations', '0002_dropbox_only.sql'), 'utf8');
  assert.match(sql, /CHECK \(provider IN \('dropbox'\)\)/);
  assert.match(sql, /object_type/);
  assert.match(sql, /dropbox_cover_account_id/);
  assert.match(sql, /dropbox_cover_path/);
  assert.match(sql, /last_verified_at/);
});

test('direct-upload migration exists and widens only the drafts source CHECK', () => {
  assert.ok(existsSync(join(workerDir, 'migrations', '0004_direct_upload_drafts.sql')));
  const sql = readFileSync(join(workerDir, 'migrations', '0004_direct_upload_drafts.sql'), 'utf8');
  assert.match(sql, /CHECK \(source IN \('telegram_dm', 'direct_upload'\)\)/);
  assert.match(sql, /CREATE INDEX idx_drafts_status/);
  assert.match(sql, /CREATE INDEX idx_drafts_pending_edit/);
});
