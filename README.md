# 🎧 SONORA — Listen deeper.

A dark, gold-accented music player with a Cloudflare-native backend that ingests
audio from Telegram and publishes a live catalog.

<p>
<a href="https://github.com/Mr-A01/sonora"><img alt="Upstream" src="https://img.shields.io/badge/upstream-Mr--A01%2Fsonora-D9A441?style=flat-square"></a>
<img alt="No build step" src="https://img.shields.io/badge/player-no%20build%20step-7FA98A?style=flat-square">
<img alt="Workers" src="https://img.shields.io/badge/backend-Cloudflare%20Workers-F38020?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-MIT-9A8F7E?style=flat-square">
</p>

## ✨ Features

- **Player** — real audio playback, playlists, library, local stats, ID3
  tags and embedded artwork read in the browser.
- **Audio Studio** — one unified Web Audio graph: enhanced 10-band EQ
  (per-band frequency/Q, draggable response curve), bass/treble tone,
  preamp, limiter, Mid/Side stereo width, balance, playback speed with
  pitch preservation, HRTF/equal-power spatial audio, room ambience
  and reverb, A/B bypass (limiter retained), visualizer modes, and
  importable/exportable profiles. Playback stays on `HTMLAudioElement`
  streaming — nothing is fully decoded into RAM.
- **Local files** — play your own MP3/WAV/FLAC/OGG/M4A/AAC/OPUS files in
  the browser via object URLs. Never uploaded, never added to the
  catalog, and the selection does not survive a restart.
- **PWA** — installable app shell with offline support for the player
  UI (catalog and media still need a connection). See
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §13.5.
- **Desktop** — Tauri 2 Linux scaffolding in `src-tauri/` (AppImage
  target). Not built in this environment; see
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §15.
- **Cloud catalog** — the player reads `GET /api/manifest.json` when
  `window.SONORA_API` is set; otherwise it uses the static, empty
  `audio/manifest.json`.
- **Telegram intake** — a webhook queues jobs; messages carry IDs only, never audio.
- **Owner drafts (Telegram DM)** — audio sent by an allowlisted owner in a
  private chat becomes a draft: a preview with per-field provenance
  (extracted / filename-derived / user-confirmed) and Approve / Edit /
  Discard buttons. Nothing auto-publishes; approval is always explicit.
  Files over ~20 MB cannot be delivered by the Bot API and are refused
  honestly. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §4 and
  [`docs/OPERATIONS.md`](docs/OPERATIONS.md) §6.
- **Pipeline** — download → duration probe → tags → Dropbox storage →
  lyrics → publish, with durable state at each stage.
- **Lyrics** — embedded SYLT/USLT honored; otherwise Workers AI Whisper plus a
  conservative Qwen cleanup that keeps original timings.
- **Admin SPA** — tracks, sources, Dropbox accounts, errors, health; served from
  the Worker origin so sessions stay first-party.

## 🧩 Main components

| | |
|---|---|
| `index.html`, `css/`, `js/` | Static player. No framework, no bundler. |
| `audio/manifest.json` | Offline fallback catalog (starts empty). |
| `cloud/worker/` | Cloudflare Worker: routes, services, jobs, D1 migrations, tests. |
| `cloud/worker/public/admin/` | Admin interface served by the Worker. |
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
npm run dev                          # admin at /admin/
```

## 🧪 Tests

```bash
# frontend DSP/wiring tests (no browser)
node --test tests/dsp.test.js tests/audio.test.js

cd cloud/worker
npm test        # node:test, no network, mocked providers
npm run build   # wrangler dry-run bundle check
```

On Node 24 the Worker's `node --test tests/` directory form fails in
this environment; the explicit file form runs the same suites. Browser
playback verification still needs a real browser run.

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
