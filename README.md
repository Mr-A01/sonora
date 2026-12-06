# 🎧 SONORA — Listen deeper.

A dark, gold-accented music player with a Cloudflare-native backend. The owner
manages the catalog only from a private Telegram chat with the bot; audio is
stored in Dropbox and published as a live catalog for the player.

<p>
<a href="https://github.com/Mr-A01/sonora"><img alt="Upstream" src="https://img.shields.io/badge/upstream-Mr--A01%2Fsonora-D9A441?style=flat-square"></a>
<img alt="No build step" src="https://img.shields.io/badge/player-no%20build%20step-7FA98A?style=flat-square">
<img alt="Workers" src="https://img.shields.io/badge/backend-Cloudflare%20Workers-F38020?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-MIT-9A8F7E?style=flat-square">
</p>

## ✨ Features

- **Player** — real playback from published releases, personal library
  (liked tracks, saved releases and history), ID3 tags and embedded artwork.
- **Audio Studio** — one unified Web Audio graph: enhanced 10-band EQ
  (per-band frequency/Q, draggable response curve), bass/treble tone,
  preamp, limiter, Mid/Side stereo width, balance, playback speed with
  pitch preservation, HRTF/equal-power spatial audio, room ambience
  and reverb, A/B bypass (limiter retained), visualizer modes, and
  importable/exportable profiles. Playback stays on `HTMLAudioElement`
  streaming — nothing is fully decoded into RAM.
- **Local files** — play your own MP3/WAV/FLAC/OGG/M4A/AAC/OPUS files in
  the browser via object URLs. Never uploaded, never added to the
  catalog, and the selection does not survive a restart. The
  "Your files & imports" section on the home, music, and library pages
  works even when the live catalog fails to load.
- **Import Online Music**: paste a direct audio file URL and play it
  through the same player, independently of the live catalog. Only
  `http://` and `https://` direct audio URLs are accepted; web page
  URLs are not playable. Imports are never uploaded, never added to
  the catalog, and do not survive a restart. If the server sends no
  CORS headers, the track still plays directly, without EQ and the
  visualizer. Validation helpers live in `js/media-import.js`.
- **PWA** — installable app shell with offline support for the player
  UI (catalog and media still need a connection). See
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §13.5.
- **Desktop and mobile**: Tauri 2 shell in `src-tauri/` (Windows
  portable EXE, four Android APKs, native Arch package `sonora-bin`,
  DEB, and AppImage, all built by CI with SHA256 sidecars). See
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §15; the Worker CORS
  exception for the desktop origin is deployed, and verification
  inside real desktop and mobile builds is still pending.
- **Production catalog** — the player reads only the configured Cloudflare
  Worker `GET /api/manifest.json`. There is no bundled catalog or demo-audio
  fallback; only published, ready tracks appear.
- **Telegram-only management** — an inline-keyboard menu
  (Music Library, Add Music, Import Queue, Dropbox, Status, Settings,
  Help) that edits messages in place, and commands
  `/start`, `/help`, `/dropbox`, `/queue`, `/library`, `/status`,
  `/errors`, `/cancel`, guarded by an owner allowlist that fails closed.
  There is no web management interface of any kind.
- **Owner drafts (Telegram DM)** — audio sent by an allowlisted owner in a
  private chat becomes a draft: a preview with per-field provenance
  (extracted / filename-derived / ai-suggested / user-confirmed) and
  Approve / Edit / Discard buttons, plus a signed 1-hour preview link.
  Nothing auto-publishes; approval is always explicit. Files over
  ~20 MB cannot be delivered by the Bot API and are refused honestly.
  See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §4 and
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §6.
- **Pipeline** — download → duration probe → tags/cover → Workers AI
  metadata cleanup → Dropbox storage → owner review → publish, with
  durable state at each stage. Drafts from one owner are processed in
  arrival order. The AI step only cleans metadata; it never invents a
  release year and its failure never fails an import.

## 🧩 Main components

| | |
|---|---|
| `index.html`, `css/`, `js/` | Static player. No framework, no bundler. |
| `cloud/worker/src/routes/public.js` | Live published-track manifest and media URLs. |
| `cloud/worker/` | Cloudflare Worker: routes, services, jobs, D1 migrations, tests. |
| `docs/` | Agent-oriented technical documentation. |

## 🚀 Quick start

```bash
# player — no install needed
python3 -m http.server 8080          # http://localhost:8080

# backend
cd cloud/worker
npm install
cp .dev.vars.example .dev.vars       # fill placeholders; never commit
npm run migrate:local
npm run dev
```

Management happens only in the owner's private Telegram chat with the bot.
Deploying the Worker, connecting Dropbox, and registering the webhook are
covered in [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §5–§7.

## 🖥️ Desktop and mobile: Windows, Android, Arch, Debian, AppImage

Filenames below are the names CI stages the artifacts under; the
bundler's own output names are collected by glob in CI, so if a
first green run names a file differently this section is corrected
to match it. Verify every download against its `.sha256` sidecar
before running it. Build and validation details:
[`docs/OPERATIONS.md`](docs/OPERATIONS.md) §15. There is no AUR
package; install from the release asset.

### Windows: portable EXE (x86_64)

```bash
# verify the hash first, then run from any folder (no install step)
# SONORA-0.1.1-windows-x64-portable.exe
```

The EXE is unsigned (Windows SmartScreen will warn on first run)
and needs the system WebView2 runtime: preinstalled on Windows 11,
present on most updated Windows 10 systems. Without WebView2 it
cannot render; install the Evergreen WebView2 Runtime from
Microsoft and relaunch. It bundles no browser engine.

### Android: four APKs (version 0.1.1)

| File | Install on |
|---|---|
| `SONORA-0.1.1-android-universal.apk` | Any supported device (largest file) |
| `SONORA-0.1.1-android-arm64-v8a.apk` | Modern 64-bit ARM phones |
| `SONORA-0.1.1-android-armeabi-v7a.apk` | 32-bit ARM devices, including the likely Galaxy S6 variant (unverified on a real S6) |
| `SONORA-0.1.1-android-x86_64.apk` | 64-bit x86 emulators and devices |

```bash
# install one APK on a connected device (enable sideloading first)
adb install SONORA-0.1.1-android-arm64-v8a.apk
```

APKs built without the owner's signing secrets are TEST-SIGNED
with a random ephemeral key generated for that run only (see the
`TEST-SIGNED.txt` marker in each artifact and the certificate
fingerprint in the run log). They are installable for testing
but are not release signatures: uninstall a test-signed app
before installing a release-key build, because Android updates
require identical signatures. Physical-device testing is still
the owner's step and has not been done from CI.

Startup and catalog on Android: the app UI renders without waiting
for the online catalog; the manifest fetch aborts after 12 seconds
with one bounded retry, and a failed load shows a Retry button
instead of a blank library. The Android WebView origin
(`http://tauri.localhost`) is allowlisted on the Worker, but the
fix takes effect only after the Worker is redeployed from the
upstream main branch. To observe cold-start timing on a device,
read `JSON.stringify(window.SONORA_BOOT)` in the WebView console:
it reports milliseconds to first render and to catalog ready or
error. See [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §15.10.

### Arch Linux: native package

```bash
# install (from the GitHub Release asset)
sudo pacman -U ./sonora-bin-0.1.1-1-x86_64.pkg.tar.zst

# run (also in the desktop menu as SONORA)
sonora

# uninstall
sudo pacman -Rns sonora-bin
```

The package uses the host GTK 3, WebKitGTK 4.1, and GStreamer
libraries and plugins — no bundled runtime. Runtime dependencies are
declared in the package (`webkit2gtk-4.1`, `gtk3`, `gstreamer`,
`gst-plugins-base`, `gst-plugins-good`, `gst-plugins-bad`,
`gst-libav`, `glib2`).

### Debian/Ubuntu: DEB

```bash
# install (from the GitHub Release asset; resolves the declared runtime deps)
sudo apt-get install ./sonora_0.1.1_amd64.deb

# run
sonora

# uninstall
sudo apt-get remove sonora
```

The DEB filename follows the bundler convention and is confirmed
by the first green CI run. It declares the host WebKitGTK, GTK,
and GStreamer runtime packages as dependencies and bundles no
runtime of its own.

### Linux: AppImage (portable, x86_64)

```bash
# make executable and run (needs FUSE, libfuse2, on the host)
chmod +x SONORA_0.1.1_amd64.AppImage
./SONORA_0.1.1_amd64.AppImage
```

The AppImage filename follows the bundler convention and is
confirmed by the first green CI run. It uses the host GTK,
WebKitGTK, and GStreamer libraries and plugins and bundles no
GStreamer runtime. Without FUSE on the host, extract it instead:
`./SONORA_0.1.1_amd64.AppImage --appimage-extract` and run
`squashfs-root/AppRun`.

## 🧪 Tests

```bash
# frontend suites (no browser)
node --test tests/*.test.js

cd cloud/worker
npm test        # node:test, no network, mocked providers
npm run build   # wrangler dry-run bundle check
```

Tests are offline by design. Browser playback verification still needs a
real browser run, and provider connectivity is only proven by
`GET /api/health` on the deployed Worker.

## 📚 Documentation

- [`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md) — start here: invariants, contracts, limitations.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — real data flows, schema, state machines.
- [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) — commands, fixtures, local workflow.
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — resources, secrets, deploy, recovery.
- [`AGENTS.md`](AGENTS.md) — entry point for coding agents.

Persian version: [`README-fa.md`](README-fa.md)

## 🔐 Configuration note

Never commit `.dev.vars` or real tokens. Local tests and builds are offline by
design; provider connectivity is only proven by `GET /api/health` on the deployed
Worker. See [`docs/OPERATIONS.md`](docs/OPERATIONS.md).

## 📄 License

MIT — see [`LICENSE`](LICENSE).
