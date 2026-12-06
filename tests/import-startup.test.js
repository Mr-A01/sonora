'use strict';
/* SONORA startup, independence and direct-import tests (static checks plus
   pure-helper unit tests, no browser or device). These do NOT claim that
   browser playback or physical-device behavior was verified — see
   docs/DEVELOPMENT.md for the manual and browser checks. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const imp = require('../js/media-import.js');

test('import URL validation accepts http(s) and rejects everything else', () => {
  assert.equal(imp.validateImportUrl('https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3').ok, true);
  assert.equal(imp.validateImportUrl('http://example.com/song.mp3').ok, true);
  assert.equal(imp.validateImportUrl('  https://example.com/song.mp3  ').url, 'https://example.com/song.mp3');
  assert.deepEqual(imp.validateImportUrl(''), { ok: false, reason: 'empty' });
  assert.deepEqual(imp.validateImportUrl('   '), { ok: false, reason: 'empty' });
  assert.equal(imp.validateImportUrl('not a url').reason, 'not-a-url');
  assert.equal(imp.validateImportUrl('/relative/path.mp3').reason, 'not-a-url');
  assert.equal(imp.validateImportUrl('javascript:alert(1)').reason, 'bad-scheme');
  assert.equal(imp.validateImportUrl('data:audio/mpeg;base64,xxx').reason, 'bad-scheme');
  assert.equal(imp.validateImportUrl('ftp://example.com/song.mp3').reason, 'bad-scheme');
  assert.equal(imp.validateImportUrl('https://').reason, 'not-a-url');
  assert.equal(imp.validateImportUrl('https://example.com/' + 'a'.repeat(2048)).reason, 'too-long');
});

test('import audio-extension check is a warning signal only', () => {
  assert.equal(imp.hasAudioExtension('https://example.com/song.mp3'), true);
  assert.equal(imp.hasAudioExtension('https://example.com/SONG.MP3'), true);
  assert.equal(imp.hasAudioExtension('https://example.com/song.m4a?token=abc'), true);
  assert.equal(imp.hasAudioExtension('https://example.com/song.flac'), true);
  assert.equal(imp.hasAudioExtension('https://example.com/song.opus'), true);
  assert.equal(imp.hasAudioExtension('https://example.com/page.html'), false);
  /* Extensionless media endpoints are playable too: never reject on this. */
  assert.equal(imp.hasAudioExtension('https://sonora-cloud.nvidiacs03.workers.dev/api/media/abc123'), false);
});

test('import titles come from the URL path and never throw', () => {
  assert.equal(imp.importTitleFromUrl('https://example.com/My%20Song-2024_final.mp3'), 'My Song 2024 final');
  assert.equal(imp.importTitleFromUrl('https://example.com/song.mp3?x=1'), 'song');
  assert.equal(imp.importTitleFromUrl('https://example.com/'), 'example.com');
  assert.equal(imp.importTitleFromUrl('not a url'), 'Imported track');
  assert.equal(imp.importTitleFromUrl(''), 'Imported track');
});

test('font stylesheets never block first paint', () => {
  const html = read('index.html');
  /* The noscript block intentionally uses plain blocking links: it only
     applies when scripts are disabled, when the swap cannot run. */
  const live = html.slice(0, html.indexOf('<noscript>'));
  const fontLinks = live.match(/<link[^>]*fontsource[^>]*>/g) || [];
  assert.ok(fontLinks.length >= 8, 'all eight font stylesheets are still linked');
  for (const link of fontLinks) {
    assert.ok(link.includes('media="print"'), 'font link must start non-blocking: ' + link);
    assert.ok(link.includes("onload=\"this.media='all'\""), 'font link must swap to all media on load: ' + link);
  }
  assert.ok(html.includes('<noscript>'), 'a noscript font fallback must exist for no-JS clients');
  const noscript = html.slice(html.indexOf('<noscript>'), html.indexOf('</noscript>'));
  assert.equal((noscript.match(/fontsource/g) || []).length, 8, 'noscript fallback covers all eight font stylesheets');
});

test('import helpers are loaded before the player script', () => {
  const html = read('index.html');
  const impTag = html.indexOf('js/media-import.js');
  const appTag = html.indexOf('js/app.js');
  assert.ok(impTag > 0 && appTag > impTag, 'media-import.js must load before app.js');
});

test('manifest fetch is bounded: timeout, one retry, retry action', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('MANIFEST_TIMEOUT_MS=12000'), 'manifest timeout is 12s');
  assert.ok(app.includes('AbortController'), 'manifest fetch uses AbortController');
  assert.ok(app.includes('manifestAttempts<2'), 'at most one bounded retry');
  assert.ok(app.includes("case 'catalog-retry'"), 'a Retry action exists for catalog errors');
  assert.ok(app.includes('window.SONORA_CATALOG_ERROR=true'), 'catalog failures are still surfaced');
});

test('boot timing marks are exposed for device observation', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('window.SONORA_BOOT='), 'SONORA_BOOT marks object exists');
  assert.ok(app.includes('firstRenderMs'), 'first-render timing is recorded');
  assert.ok(app.includes('catalogMs'), 'catalog timing is recorded');
});

test('files and imports section renders independently of the catalog', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('function filesSectionHTML('), 'shared files/imports section exists');
  const home = app.slice(app.indexOf('function pgHome('), app.indexOf('function pgMusic('));
  assert.ok(home.includes('h+=filesSectionHTML();'), 'home renders the files section');
  assert.ok(home.indexOf('h+=filesSectionHTML();') < home.indexOf('if(ALBUMS.length)'), 'home files section is not gated on the catalog');
  const music = app.slice(app.indexOf('function pgMusic('), app.indexOf('function pgAlbum('));
  assert.ok(music.includes('h+=filesSectionHTML();'), 'music page renders the files section');
  const library = app.slice(app.indexOf('function pgLibrary('), app.indexOf('var PAGES='));
  assert.ok(library.includes("data-v=\"files\""), 'library has a files tab');
  assert.ok(library.includes('filesSectionHTML(false)'), 'library files tab renders the section');
});

test('import form and playback paths exist in the player', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('data-import-form'), 'import form is rendered');
  assert.ok(app.includes('function handleImportSubmit('), 'import submit handler exists');
  assert.ok(app.includes("case 'import-play'"), 'import play action exists');
  assert.ok(app.includes("case 'import-remove'"), 'import remove action exists');
  assert.ok(app.includes("case 'import-clear'"), 'import clear action exists');
  assert.ok(app.includes("al:'__import__'"), 'imports have their own playback album key');
  assert.ok(app.includes('function playImport('), 'import playback entry point exists');
  assert.ok(app.includes('function probeImportUrl('), 'CORS probe exists');
  assert.ok(app.includes("method:'HEAD'"), 'probe uses HEAD');
  assert.ok(app.includes("mode:'cors'"), 'probe uses CORS mode');
  assert.ok(app.includes('IMPORT_PROBE_TIMEOUT_MS=6000'), 'probe timeout is 6s');
});

test('dual audio elements: direct fallback exists and the visualizer guards it', () => {
  const app = read('js/app.js');
  assert.ok(app.includes('var audioEl=new Audio();'), 'graph element is created as audioEl');
  assert.ok(app.includes('audioEl.crossOrigin="anonymous"'), 'graph element keeps crossOrigin anonymous');
  assert.ok(app.includes('var graphEl=audioEl;'), 'graph element has a stable alias for swaps');
  assert.ok(app.includes('var directEl=null;'), 'direct element is created lazily');
  assert.ok(app.includes('function useDirectElement('), 'direct element swap exists');
  assert.ok(app.includes('function useGraphElement('), 'graph element swap exists');
  assert.ok(app.includes('function bindAudioEvents('), 'shared audio events follow the active element');
  assert.ok(app.includes('audioEl!==directEl'), 'visualizer skips the analyser for direct playback');
  assert.ok(app.includes('function onAudioEnded'), 'end-of-track handling is shared');
});

test('local file input is class-based so every panel instance works', () => {
  const app = read('js/app.js');
  assert.ok(!app.includes('id="localFileInput"'), 'no duplicate file-input id');
  assert.ok(app.includes('class="localFileInput"'), 'file input uses a class');
  assert.ok(app.includes("classList.contains('localFileInput')"), 'change handler matches the class');
});

test('desktop staging copies the whole js directory, including the import helpers', () => {
  const stage = read('scripts/stage-desktop.mjs');
  assert.ok(stage.includes("'js'"), 'stage-desktop copies js/ wholesale');
});

test('import status and list refresh in place after playback starts or fails', () => {
  const app = read('js/app.js');
  /* Regression: after a successful import the panel kept showing both
     "Loading imported track…" and "No imported tracks yet." because the
     list is a render-time snapshot and nothing refreshed it. The list is
     now a refreshable container, and playback start/failure refresh it. */
  assert.ok(app.includes('function importListHTML('), 'import list markup is a separate helper');
  assert.ok(app.includes("if(!importTracks.length)h+='<p class=\"eq-note\">No imported tracks yet.</p>';"), 'empty state is emitted only when the list is empty');
  const panel = app.slice(app.indexOf('function importPanelHTML('), app.indexOf('function filesSectionHTML('));
  assert.ok(panel.includes("data-import-list"), 'panel wraps the list in a refreshable container');
  assert.ok(panel.includes('importListHTML()'), 'panel renders the list through the helper');
  assert.ok(!panel.includes('No imported tracks yet.'), 'panel no longer bakes the empty state outside the refreshable list');
  assert.ok(app.includes('function refreshImportPanels('), 'in-place panel refresh exists');
  assert.ok(app.includes("$$('[data-import-list]')"), 'refresh re-renders every list container');
  assert.ok(app.includes("$$('[data-import-status]')"), 'refresh re-syncs every status element');
  const attempt = app.slice(app.indexOf('function attemptImportPlay('), app.indexOf('function playImport('));
  assert.ok(attempt.includes("setImportStatus('')"), 'playback start clears the loading status');
  assert.ok(attempt.includes('pr.then(function(){'), 'play() success is observed, not assumed');
  assert.ok((attempt.match(/refreshImportPanels\(\);/g) || []).length >= 3, 'success, element-error and play-failure paths all refresh the panels');
  assert.ok(!/[^a-zA-Z]render\(\);/.test(attempt), 'the play path refreshes in place instead of a full re-render (which would scroll to top and wipe the form)');
  const remove = app.slice(app.indexOf('function removeImport('), app.indexOf('function importListHTML('));
  assert.ok(remove.includes('refreshImportPanels()'), 'removing a track refreshes the panels');
  const clear = app.slice(app.indexOf('function clearImports('), app.indexOf('function importListHTML('));
  assert.ok(clear.includes('refreshImportPanels()'), 'clearing the list refreshes the panels');
});

test('Worker allowlist covers the Android and Windows WebView origins', () => {
  const config = read('cloud/worker/wrangler.jsonc');
  assert.ok(config.includes('http://tauri.localhost'), 'http tauri.localhost is allowlisted');
  assert.ok(config.includes('https://tauri.localhost'), 'https tauri.localhost is allowlisted');
  assert.ok(config.includes('tauri://localhost'), 'desktop tauri origin is still allowlisted');
  assert.ok(config.includes('ea9a3971-aa5a-4ca2-8cf2-585af04772bd'), 'D1 database id is unchanged');
});
