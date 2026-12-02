'use strict';
/* SONORA manifest/media contract tests (static checks, no browser).
   The player must fetch the D1-backed manifest from the Worker origin,
   use the manifest's file/cover URLs verbatim, and never let the service
   worker cache API responses. These do NOT claim browser playback was
   verified — see docs/DEVELOPMENT.md for the manual checks. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('player builds the remote manifest URL from SONORA_API and falls back to the static file', () => {
  const app = read('js/app.js');
  assert.ok(
    app.includes("String(window.SONORA_API).replace(/\\/$/,'')+'/api/manifest.json'"),
    'remote manifest URL is SONORA_API + /api/manifest.json'
  );
  assert.ok(app.includes("fetch('audio/manifest.json')"), 'static manifest remains the offline fallback');
  // An empty remote catalog stays empty: no static fetch after a successful empty response.
  const load = app.slice(app.indexOf('function loadManifest()'), app.indexOf('function verifyCover'));
  assert.ok(load.includes('if(!d||!d.tracks||!d.tracks.length)return;'), 'empty remote catalog returns early');
});

test('player uses manifest file/cover URLs verbatim for playback and art', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('if(tr&&tr.file)return tr.file;'), 'trackAudioUrl returns the manifest file URL verbatim');
  assert.ok(app.includes('if(tr&&tr.cover&&noImg)return tr.cover;'), 'coverFor returns the manifest cover URL verbatim');
  assert.ok(!app.includes('dropbox'), 'player never references storage directly');
  assert.ok(!app.includes('api.dropboxapi.com'), 'player never talks to a provider API');
});

test('worker manifest keeps the contract keys and Worker media endpoints', () => {
  const pub = read('cloud/worker/src/routes/public.js');
  for (const key of ['id:', 'file:', 'title:', 'artist:', 'album:', 'year:', 'genre:', 'duration:', 'cover:']) {
    assert.ok(pub.includes(key), `toManifestTrack must keep the ${key} key`);
  }
  assert.ok(pub.includes("`${prefix}/api/media/${track.id}`"), 'file points at the Worker media endpoint');
  assert.ok(pub.includes("`${prefix}/api/media/${track.id}/cover`"), 'cover points at the Worker cover endpoint');
  assert.ok(!pub.includes('MEDIA_BASE_URL'), 'no storage base URL in the manifest');
  assert.ok(pub.includes("status = 'ready'"), 'only ready tracks leave the manifest');
});

test('service worker never caches API responses and keeps the shell-only list', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes("var CACHE_PREFIX = 'sonora-';"), 'cache uses the sonora- prefix');
  assert.ok(sw.includes('ownedCacheKeys'), 'activation deletes only sonora- caches');
  const start = sw.indexOf("endsWith('/api/manifest.json')");
  const end = sw.indexOf('/* Only shell-listed');
  const manifestBranch = sw.slice(start, end);
  assert.ok(start > 0 && end > start, 'manifest branch located');
  assert.ok(manifestBranch.includes('fetch(req)'), 'manifest is network-first');
  assert.ok(!manifestBranch.includes('cache.put'), 'manifest responses are never cached');
  assert.ok(sw.includes('isMediaRequest(url)'), 'media traffic passes through untouched');
  assert.ok(!sw.includes('isAdminRequest'), 'no admin guard remains in the service worker');
  assert.ok(!sw.includes('/api/admin/'), 'no admin path reference remains');
});
