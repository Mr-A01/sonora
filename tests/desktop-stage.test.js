// Desktop staging contract: scripts/stage-desktop.mjs must copy ONLY the
// maintained player files into generated desktop/dist, verbatim, and the
// Tauri shell config must agree with it. desktop/dist is generated and
// git-ignored; this test removes it again afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'desktop', 'dist');
const WORKER_ORIGIN = 'https://sonora-cloud.nvidiacs03.workers.dev';

function listFiles(dir, base = '') {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = base ? `${base}/${entry}` : entry;
    if (statSync(full).isDirectory()) found.push(...listFiles(full, rel));
    else found.push(rel);
  }
  return found.sort();
}

test('desktop staging copies exactly the maintained player files, verbatim', () => {
  try {
    const stdout = execFileSync('node', ['scripts/stage-desktop.mjs'], { cwd: root, encoding: 'utf8' });
    assert.match(stdout, /Staged 6 entries/);
    const expected = [
      'css/eq.css',
      'css/fixes.css',
      'css/styles.css',
      'icons/icon-192.png',
      'icons/icon-32.png',
      'icons/icon-512.png',
      'icons/icon-maskable-512.png',
      'index.html',
      'js/app.js',
      'js/data.js',
      'js/dsp.js',
      'js/eq.js',
      'js/id3.js',
      'js/media-import.js',
      'manifest.webmanifest',
      'sw.js',
    ];
    assert.deepEqual(listFiles(out), expected);
    // Staging is a verbatim copy: the staged player must equal the web root.
    assert.equal(
      readFileSync(join(out, 'index.html'), 'utf8'),
      readFileSync(join(root, 'index.html'), 'utf8'),
    );
    // Production catalog: the staged player points at the Cloudflare Worker.
    assert.ok(
      readFileSync(join(out, 'index.html'), 'utf8').includes(`window.SONORA_API = '${WORKER_ORIGIN}'`),
      'staged index.html must carry the production Worker origin',
    );
    // Nothing else may leak into the desktop bundle: no Worker source, no docs.
    assert.ok(!existsSync(join(out, 'audio')), 'no static catalog is staged');
    assert.ok(!existsSync(join(out, 'cloud')), 'no Worker source is staged');
  } finally {
    // Cleanup scope is desktop/dist ONLY: the staging script owns that
    // directory, and nothing else under desktop/ (or the repo) may be
    // removed by a test. Deleting the whole desktop/ tree here was a
    // live review finding (PR #3, P2); do not widen it again.
    rmSync(out, { recursive: true, force: true });
  }
});

test('tauri shell config agrees with the staging output and grants no plugins', () => {
  const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  assert.equal(conf.productName, 'SONORA');
  assert.equal(conf.identifier, 'com.mhdlabs.sonora');
  assert.equal(conf.version, '0.1.1');
  assert.equal(conf.build.frontendDist, '../desktop/dist');
  // Targets semantics: the config lists the full union of bundle
  // targets, and every CI job selects its own subset with an explicit
  // `--bundles` flag, so no job's output depends on the union order
  // and the pacman job stays byte-identical to the pacman-only era.
  // See docs/OPERATIONS.md §15.4 for the per-job selection table.
  assert.deepEqual(conf.bundle.targets, ['pacman', 'deb', 'appimage', 'app']);
  for (const icon of conf.bundle.icon) {
    assert.ok(existsSync(join(root, 'src-tauri', icon)), `bundled icon exists: ${icon}`);
  }
  // Native Arch packaging: the pacman target must declare the package name
  // and the host runtime dependencies (no bundled GTK/WebKitGTK/GStreamer).
  // The pacman settings live under bundle.linux.pacman (PacmanConfig in
  // tauri-utils); a top-level bundle.pacman key is rejected by the config
  // parser (deny_unknown_fields), which failed CI run #1 outright.
  assert.ok(!('pacman' in conf.bundle), 'no top-level bundle.pacman key: it belongs under bundle.linux');
  // Pacman byte-equivalence: the pacman section must stay exactly as
  // validated by the Arch CI job (package name, release, dependency
  // names in bundler order). Any change here changes the generated
  // PKGBUILD/.SRCINFO and the published package metadata.
  assert.deepEqual(conf.bundle.linux.pacman, {
    depends: ['glib2', 'gstreamer', 'gst-libav', 'gst-plugins-bad', 'gst-plugins-base', 'gst-plugins-good', 'gtk3', 'webkit2gtk-4.1'],
    maintainer: 'MHDLabs',
    pkgname: 'sonora-bin',
    pkgrel: '1',
  });
  // DEB: host runtime dependencies, declared for the Debian control
  // file. CI reads the real control file and asserts the webkit/gtk/
  // gstreamer entries; these names are the Ubuntu 22.04 package names.
  assert.ok(conf.bundle.linux.deb.depends.includes('libwebkit2gtk-4.1-0'), 'webkit2gtk runtime dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('libgtk-3-0'), 'gtk3 runtime dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('libgstreamer1.0-0'), 'gstreamer runtime dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-plugins-base'), 'gstreamer base plugins dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-plugins-good'), 'gstreamer good plugins dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-plugins-bad'), 'gstreamer bad plugins dep declared for deb');
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-libav'), 'ffmpeg decoder dep declared for deb');
  // AppImage: bundleMediaFramework MUST stay false. Bundling the
  // GStreamer runtime without its plugin modules was the December 3
  // AppImage failure (elements not found + GLib/GStreamer criticals);
  // the AppImage uses the host GStreamer plugins like every other
  // target. CI additionally asserts no bundled GStreamer .so files.
  assert.equal(conf.bundle.linux.appimage.bundleMediaFramework, false, 'AppImage must not bundle the GStreamer runtime');
  // Windows: portable EXE decision. No NSIS/MSI installer is
  // configured: the deliverable is the bare release executable plus
  // a SHA256 sidecar. webviewInstallMode documents the installer
  // behaviour only (download the WebView2 bootstrapper); it does NOT
  // make the bare exe self-sufficient: the exe needs the system
  // WebView2 runtime (preinstalled on Windows 11, usually present
  // on updated Windows 10). See docs/OPERATIONS.md §15.6.
  assert.ok(!('nsis' in (conf.bundle.windows || {})), 'no NSIS installer: portable exe only');
  assert.ok(!('wix' in (conf.bundle.windows || {})), 'no WiX installer: portable exe only');
  assert.equal(conf.bundle.windows.webviewInstallMode.type, 'downloadBootstrapper');
  assert.equal(conf.bundle.windows.webviewInstallMode.silent, true);
  // Mobile entry point: Android/iOS have no main(), so the builder
  // must also exist as a library entry point. src/main.rs is the
  // desktop binary entry point and is intentionally NOT the mobile
  // one; lib.rs carries mobile_entry_point. The [lib] crate types
  // are what the Android Gradle build links against.
  assert.ok(existsSync(join(root, 'src-tauri', 'src', 'lib.rs')), 'shared lib.rs entry point exists for mobile');
  assert.match(
    readFileSync(join(root, 'src-tauri', 'src', 'lib.rs'), 'utf8'),
    /#\[cfg_attr\(mobile, tauri::mobile_entry_point\)\]/,
  );
  assert.equal(conf.bundle.linux.pacman.pkgname, 'sonora-bin');
  assert.equal(conf.bundle.linux.pacman.pkgrel, '1');
  assert.ok(conf.bundle.linux.pacman.depends.includes('webkit2gtk-4.1'), 'webkit2gtk runtime dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gtk3'), 'gtk3 runtime dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gstreamer'), 'gstreamer runtime dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gst-plugins-base'), 'gstreamer base plugins dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gst-plugins-good'), 'gstreamer good plugins dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gst-plugins-bad'), 'gstreamer bad plugins dep declared');
  assert.ok(conf.bundle.linux.pacman.depends.includes('gst-libav'), 'ffmpeg decoder dep declared');
  // CSP must permit the real behavior: Worker manifest/media fetches and
  // blob/object-URL local playback, plus the CDN fonts the player uses.
  assert.match(conf.app.security.csp, /connect-src 'self' https:/);
  assert.match(conf.app.security.csp, /media-src 'self' blob: https:/);
  assert.match(conf.app.security.csp, /font-src 'self' https:\/\/cdn\.jsdelivr\.net/);
  const cargo = readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(cargo, /name = "sonora"/);
  assert.match(cargo, /version = "0\.1\.1"/);
  // Tauri CLI 2.13.0 is the first CLI release whose pinned tauri-bundler
  // (2.11.0) ships the pacman bundle target: bundler 2.10.0 (pinned by
  // CLI 2.12.0) has no pacman bundler, and the PKGBUILD/.SRCINFO are
  // generated from bundle.linux.pacman. Pin both crates exactly until a
  // Cargo.lock is adopted, so CI builds stay deterministic. NOTE: the CLI
  // version is not the framework crate version — there is no tauri-build
  // 2.13.0 (2.8.0 is the latest 2.x, and the version tauri 2.13.0 itself
  // requires via ^2.8.0), so tauri-build pins to =2.8.0 while tauri pins
  // to =2.13.0.
  assert.match(cargo, /tauri = \{ version = "=2\.13\.0"/);
  assert.match(cargo, /tauri-build = \{ version = "=2\.8\.0"/);
  // Library crate for mobile: staticlib (iOS), cdylib (Android),
  // rlib (desktop main.rs link). The lib name is the Tauri template
  // convention (app_lib); the first Android CI run confirms the
  // generated Gradle project binds to it (see OPERATIONS §15.7).
  assert.match(cargo, /\[lib\]/);
  assert.match(cargo, /name = "app_lib"/);
  assert.match(cargo, /crate-type = \["staticlib", "cdylib", "rlib"\]/);
  assert.doesNotMatch(cargo, /tauri-plugin/);
  const caps = JSON.parse(
    readFileSync(join(root, 'src-tauri', 'capabilities', 'default.json'), 'utf8'),
  );
  assert.deepEqual(caps.permissions, []);
});
