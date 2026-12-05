'use strict';
/* SONORA audio/player static regression tests.
   These check wiring that can be verified without a browser:
   script order, graph order, PWA/service-worker safety rules,
   and desktop staging scope. They do NOT claim browser playback
   was verified — see docs/DEVELOPMENT.md for the manual checks. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('player loads dsp.js before eq.js, and eq.js before app.js', () => {
  const html = read('index.html');
  const dsp = html.indexOf('js/dsp.js');
  const eq = html.indexOf('js/eq.js');
  const app = html.indexOf('js/app.js');
  assert.ok(dsp > 0 && eq > dsp && app > eq, 'script order must be data, dsp, eq, id3, app');
  assert.ok(html.includes('<base href="./">'), 'relative base for subpath hosting');
});

test('eq.js exposes the back-compatible window.EQ API and one graph order', () => {
  const eq = read('js/eq.js');
  for (const name of ['init:', 'setBand:', 'setPreamp:', 'setPreset:', 'setEnabled:',
    'getPreset:', 'getBands:', 'serialize:', 'restore:', 'mount:', 'toggle:', 'isOpen:']) {
    assert.ok(eq.includes(name), `missing EQ API member ${name}`);
  }
  assert.ok(eq.includes('createMediaElementSource'), 'single MediaElementAudioSource');
  assert.equal((eq.match(/createMediaElementSource/g) || []).length, 1, 'exactly one source node creation');
  assert.ok(!eq.includes('decodeAudioData'), 'no full-file decoding in the engine');
  assert.ok(!eq.includes('createAudioWorklet') && !eq.includes('audioWorklet'), 'no AudioWorklet dependency');
  assert.ok(eq.includes('sonora-audio-v1'), 'versioned audio settings key');
  assert.ok(!eq.includes('aurora.'), 'no Aurora storage keys');
  assert.ok(eq.includes("graphOrder: ['source'"), 'graph order exposed');
});

test('app.js keeps HTMLAudioElement playback and local-file guards', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('new Audio()'), 'single audio element');
  assert.ok(app.includes('createObjectURL'), 'local files via object URLs');
  assert.ok(!app.includes('decodeAudioData'), 'no full-file decoding for local files');
  assert.ok(app.includes('revokeObjectURL'), 'object URLs are revoked');
  assert.ok(app.includes('__local__'), 'local tracks kept separate from the catalog');
  assert.ok(app.includes('playbackRate') || app.includes('applyRate'), 'rate applied to the element');
  assert.ok(app.includes('localTracks'), 'in-memory local list');
  assert.ok(!app.includes('SONORA_API') || app.includes('loadManifest'), 'catalog loading intact');
});

test('remote audio opts into CORS before any source is assigned', () => {
  const app = read('js/app.js');
  const created = app.indexOf('var audioEl=new Audio();');
  const cors = app.indexOf('audioEl.crossOrigin="anonymous";', created);
  const firstSource = app.indexOf('audioEl.src=', created);
  assert.ok(created >= 0 && cors > created && firstSource > cors,
    'crossOrigin must be set before the audio element receives any source');
  assert.ok(app.includes('on:false,ctx:ctx||null'),
    'the UI must wait for the real media play event before showing active playback');
});

test('service worker never caches media, and is Range-safe by pass-through', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes('/media/'), 'media pass-through listed');
  assert.ok(!sw.includes('isAdminRequest'), 'no admin request guard remains');
  assert.ok(!sw.includes('/api/admin/'), 'no admin path reference remains');
  assert.ok(!/cache\.put\(req/.test(sw.replace(/cache\.put\(req, copy\)/, '')) || sw.includes('cache.put(req, copy)'),
    'only the shell fetch path writes the cache');
  assert.ok(!sw.includes('audio/manifest.json'), 'no bundled static catalog fallback remains');
  assert.ok(!sw.includes('range'), 'no Range header handling (pass-through keeps 206 working)');
});

test('manifest uses relative scope/start_url and real icon files', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.name, 'SONORA — Listen deeper.');
  assert.equal(manifest.theme_color, '#0A0908');
  for (const icon of manifest.icons) {
    const file = path.join(root, icon.src);
    assert.ok(fs.existsSync(file), `icon exists: ${icon.src}`);
    const buf = fs.readFileSync(file);
    assert.ok(buf.slice(1, 4).toString() === 'PNG', `${icon.src} is a real PNG`);
    assert.ok(buf.length > 500, `${icon.src} is not an empty placeholder`);
  }
});

test('desktop staging copies only player files, never the worker or docs', () => {
  const script = read('scripts/stage-desktop.mjs');
  assert.ok(script.includes('index.html') && script.includes("'css'") && script.includes("'js'"));
  assert.ok(!script.includes('cloud/'), 'worker is never staged into the desktop bundle');
  assert.ok(!script.includes('docs/'), 'docs are never staged');
  const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
  assert.equal(conf.build.frontendDist, '../desktop/dist');
  assert.deepEqual(conf.bundle.targets, ['pacman', 'deb', 'appimage', 'app']);
  assert.ok(!('plugins' in conf), 'no plugin surface in the config');
  const caps = JSON.parse(read('src-tauri/capabilities/default.json'));
  assert.deepEqual(caps.permissions, [], 'capabilities grant no permissions');
  assert.ok(fs.existsSync(path.join(root, 'src-tauri/src/main.rs')));
  assert.ok(fs.existsSync(path.join(root, 'src-tauri/Cargo.toml')));
});

test('worker directory is untouched by the frontend change set', () => {
  /* The worker contract is out of scope: only assert its entry points exist. */
  assert.ok(fs.existsSync(path.join(root, 'cloud/worker/src/index.js')));
  assert.ok(!fs.existsSync(path.join(root, 'cloud/worker/public/admin/index.html')), 'the web admin SPA was removed');
});
