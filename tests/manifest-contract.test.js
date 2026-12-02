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

test('player uses only the configured production Worker manifest', () => {
  const app = read('js/app.js');
  const html = read('index.html');
  assert.ok(
    app.includes("String(window.SONORA_API).replace(/\\/$/,'')+'/api/manifest.json'"),
    'remote manifest URL is SONORA_API + /api/manifest.json'
  );
  assert.ok(html.includes("window.SONORA_API = 'https://sonora-cloud.nvidiacs03.workers.dev';"), 'production Worker is configured');
  assert.ok(!app.includes("fetch('audio/manifest.json')"), 'no static/demo manifest fallback exists');
  assert.ok(!app.includes("audio/'+tr.id+'.mp3"), 'no bundled track-path fallback exists');
  assert.ok(!app.includes("audio/track1.mp3"), 'no sample audio fallback exists');
  const load = app.slice(app.indexOf('function loadManifest()'), app.indexOf('function verifyCover'));
  assert.ok(load.includes('Array.isArray(d.tracks)'), 'manifest tracks are validated');
  assert.ok(load.includes("window.SONORA_CATALOG_ERROR=true"), 'catalog failures are surfaced instead of showing stale content');
});

test('production UI exposes no demo-only sections or bundled audio fallbacks', () => {
  const app = read('js/app.js');
  const data = read('js/data.js');
  assert.ok(app.includes('var PAGES={home:pgHome,music:pgMusic,album:pgAlbum,library:pgLibrary};'), 'only production catalog pages are routable');
  assert.ok(!app.includes("data-p=\\\"stats\\\""), 'removed profile/stats page has no navigation link');
  assert.ok(!app.includes('Try “midnight”, “ambient”, “tokyo”'), 'no hard-coded demo search suggestions');
  assert.ok(!app.includes("var fb=['audio/track1.mp3'"), 'no bundled demo playback fallback');
  assert.ok(!data.includes("id:'st1'"), 'no fictional story dataset');
  assert.ok(!data.includes("id:'ev1'"), 'no fictional event dataset');
});

test('every configured page route resolves to a declared renderer', () => {
  const app = read('js/app.js');
  const pages = app.match(/var PAGES\s*=\s*\{([^}]+)\};/);
  assert.ok(pages, 'page renderer map must exist');
  const renderers = Array.from(pages[1].matchAll(/:\s*([A-Za-z_$][\w$]*)/g), (match) => match[1]);
  assert.ok(renderers.length > 0, 'page renderer map must not be empty');
  for (const renderer of renderers) {
    assert.ok(app.includes('function ' + renderer + '('), 'missing page renderer: ' + renderer);
  }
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

test('service worker does not intercept or cache the live catalog API', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes("var CACHE_PREFIX = 'sonora-';"), 'cache uses the sonora- prefix');
  assert.ok(sw.includes('ownedCacheKeys'), 'activation deletes only sonora- caches');
  assert.ok(!sw.includes("endsWith('/api/manifest.json')"), 'manifest requests pass through directly to the Worker');
  assert.ok(sw.includes("var CACHE = CACHE_PREFIX + 'shell-v2';"), 'app shell cache is versioned to invalidate old demo shell');
  assert.ok(sw.includes('isMediaRequest(url)'), 'media traffic passes through untouched');
  assert.ok(!sw.includes('isAdminRequest'), 'no admin guard remains in the service worker');
  assert.ok(!sw.includes('/api/admin/'), 'no admin path reference remains');
});
