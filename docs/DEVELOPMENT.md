# Development

All commands are offline-safe. Nothing here requires Telegram, Dropbox, or
Cloudflare credentials. Live provider checks belong in `OPERATIONS.md`.

## Prerequisites

| Need | For | Notes |
|---|---|---|
| Node.js ≥ 22.5 | Worker tests (uses built-in `node:sqlite`) | developed on v26.11.1; glob test commands below also run on Node 24.22.1 |
| `npm` | Worker dependencies (only `wrangler`) | lockfile committed |
| Python 3 or `npx serve` | Serving the static player locally | any static server works |
| Cloudflare account | `wrangler dev` bindings beyond local D1/Queues emulation | not needed for tests |

## Repository root vs Worker directory

| Task | Where |
|---|---|
| Static player preview | repository root |
| Anything `npm`/`wrangler` | `cloud/worker/` |
| Docs | repository root (`docs/`) |

There is intentionally no root `package.json`; the Worker dependency tree is the
only one.

## Frontend tests (Audio Studio)

```bash
node --test tests/*.test.js   # pure DSP + wiring + manifest contract + service worker, no browser
```

The glob form runs all seven suites in `tests/` (`audio-graph`, `audio`,
`desktop-stage`, `dsp`, `manifest-contract`, `packaging-metadata`,
`sw-cache`). Browser playback, DSP audibility, PWA install and Tauri
behaviour still need a real browser / build run; these tests do not
claim them. Manual checks that remain:

- Empty catalog startup, production Worker manifest load, and explicit unavailable state when the Worker cannot be reached.
- Play/pause, seek, volume, previous/next, shuffle, repeat, track end.
- Local files: picker, drag-and-drop, remove/clear, seek, unsupported
  file error, no console errors.
- EQ curve drag, presets, A/B bypass (limiter stays on), spatial pad,
  ambience/reverb wet/dry, profile export/import round-trip, invalid
  import rejection.
- PWA: manifest loads under `/sonora/`, service worker registers,
  offline shell loads, remote streaming and Range requests unaffected.
- Desktop: see OPERATIONS §15 (unbuilt in this environment).

## Static player

```bash
python3 -m http.server 8080     # http://localhost:8080
# or
npx serve .
```

The production Worker URL is configured in `index.html`. For local development,
change that value to the local Worker origin and set `ALLOWED_ORIGINS=http://localhost:8080`
in `.dev.vars` before starting the Worker:

```html
<script>window.SONORA_API = 'https://<worker-host>';</script>
```

There is no static manifest fallback. If the Worker cannot be reached, the
player displays an unavailable state rather than demo or stale catalog data.
Checks that matter for site changes:

- The page loads with an empty catalog and no console errors.
- Nav, search, and player render (catalog-independent UI).
- `css/*.css` and `js/*.js` paths resolve from `/`; `index.html` uses
  `<base href="./">` so GitHub Pages sub-paths work. The PWA manifest
  and service worker use relative `./` URLs for the same reason; do
  not change them to root-absolute paths.
- Published music metadata comes from the Worker manifest. Keep the contract
  shape (`id`, `file`, `title`, `artist`, `album`, optional `year`, `genre`,
  `duration`, `cover`) aligned with `cloud/worker/src/routes/public.js`.

## Worker: install, test, build

```bash
cd cloud/worker
npm install
npm test                 # node --test tests/*.test.js  (offline, no network)
npm run build            # wrangler deploy --dry-run --outdir=.wrangler/dry-run
```

`npm test` uses:

- `tests/harness.js` — a D1 shim over `node:sqlite` that executes the real
  migrations in filename order (0001–0005, so new tables are available to
  tests automatically), plus fake `AI` and `IMPORT_QUEUE` bindings and a
  stubbed Telegram/Dropbox `fetch` layer backed by an in-memory object store.
  Migrations are auto-applied by the harness; there is no separate
  test-database setup step.
- `tests/fixtures.js` — synthesizes real MP3 frames and ID3v2 frames (TIT2, TPE1,
  TALB, TYER, USLT, APIC, SYLT) so audio parsing is exercised, not stubbed.
- `globalThis.fetch` stubs in `tests/harness.js` (`stubExternal`) for the Telegram
  download path and the Dropbox API.

Coverage by file:

| File | Focus |
|---|---|
| `webhook.test.js` | secret validation, dedupe, non-private updates ignored, oversized rejection, short audio accepted |
| `telegram-drafts.test.js` | owner allowlist (fail closed), draft creation, duplicate delivery, preview/callbacks, publish/discard |
| `telegram-menu.test.js` | six-button main menu, label→command mapping, pagination, status/error rendering |
| `pipeline.test.js` | full draft import to `awaiting_review`, download/Dropbox failures fail closed, retry/discard, deletion |
| `ordering.test.js` | atomic per-owner sequence allocation, ordering gate, failed drafts do not block |
| `ai-cleanup.test.js` | AI cleanup normalization, Persian preservation, year-evidence rule, failure keeps deterministic values |
| `draft-preview.test.js` | signed preview Range/HEAD, expired/tampered/wrong-owner rejection, removed routes answer 404 |
| `dropbox-oauth.test.js` | redirect URI derivation, single-use expiring states, encrypted account storage, disconnect |
| `errors.test.js` | error codes + retryable flags, `recordError` fallback, `/errors` rendering |
| `media.test.js` | `/api/media` Range/206/416/404/HEAD behaviour, Dropbox Range forwarding, streaming pass-through |
| `storage.test.js` | Dropbox/D1 coordination: begin/complete/fail, `allStored` by object type, pool records, provider CHECK |
| `config.test.js` | `wrangler.jsonc` entrypoint/migrations/queue + DLQ, no assets binding, no R2, migration 0005 contents |
| `origin.test.js` | `PUBLIC_WORKER_URL` validation, Dropbox redirect URI derivation |
| `security.test.js` | removed management routes unregistered, health/manifest carry no secrets, non-owners get no detail |
| `tags.test.js` | UTF-8/Persian ID3, absent tags, APIC artwork validation, filename parsing |
| `tags-formats.test.js` | FLAC/M4A/OGG/WAV tag extraction, artwork validation, bounded corrupt-input handling |
| `audio.test.js` | duration probing: MP3 frames, FLAC STREAMINFO, M4A mvhd, OGG granule, WAV data/byte-rate; no duration floor |
| `formats.test.js` | MIME detection, content-type mapping, Dropbox object paths/metadata |

`npm run build` proves the Worker bundles. It does not deploy and does not need
credentials.

## Desktop and mobile (Tauri 2: Windows, Android, Linux)

```bash
node scripts/stage-desktop.mjs   # copies only player files to desktop/dist (generated)
```

The shell is complete (`src-tauri/`, version `0.1.2`); CI builds a
native Arch package (Tauri `pacman` target + `makepkg`), a DEB and
an AppImage, a portable Windows EXE, and four Android APKs; see
`OPERATIONS.md` §15 for the per-target workflows, the explicit
`--bundles` selections, and the validation each job runs. A local
build needs a Rust toolchain and the system WebView for the target
(WebKitGTK on Linux, WebView2 on Windows; Android additionally
needs JDK 17, the Android SDK/NDK, and the Rust Android targets).
Do not edit `desktop/dist` by hand; it is generated and
git-ignored. Do not hand-write `src-tauri/gen/` files: Android
scaffolding is generated by `cargo tauri android init` in CI and
committed back. Note the open verification items in OPERATIONS
§15.2 (real `Origin` per platform, never observed) and §15.9
(high CPU usage, user-reported and unmeasured): the online catalog
is expected to load through the deployed CORS exception, but it
has not yet been verified inside a real desktop or mobile build.

## Local Worker runtime (optional)

```bash
cd cloud/worker
cp .dev.vars.example .dev.vars      # fill placeholders; never commit
npm run migrate:local               # wrangler d1 migrations apply sonora-cloud --local
npm run dev                         # wrangler dev
```

Local emulation covers D1 and Queues. There is no web management UI to
open locally: management is the Telegram bot, and Telegram, Dropbox, and
Workers AI calls will fail locally unless the machine can reach those
hosts — that is expected here, and tests must not depend on it. Use
placeholder values only in `.dev.vars`; no live credentials in local
development. Provider behaviour is verified against the deployed Worker
(see OPERATIONS.md).

Other scripts: `npm run migrate:remote`, `npm run deploy`.

## Database migrations

```bash
cd cloud/worker
npm run migrate:local     # or migrate:remote
```

To add a migration, create `migrations/0006_<name>.sql` and never edit
an earlier migration after it has been applied to a remote database.
`tests/harness.js` loads every migration in `migrations/` in filename
order, so new tables are available to tests automatically. Migrations
0001–0004 are legacy/retained schema (see ARCHITECTURE §6); 0005 added
the Telegram-only tables and columns. Do not edit any of them in place.

## Inspecting failures

```bash
cd cloud/worker
npx wrangler tail --format pretty                    # live deployed logs
npx wrangler d1 execute sonora-cloud --remote \
  --command "SELECT status, COUNT(*) FROM jobs GROUP BY status"
npx wrangler d1 execute sonora-cloud --remote \
  --command "SELECT code, category, stage, message, created_at FROM error_log ORDER BY created_at DESC LIMIT 20"
```

Structured logs are JSON with `category` and a truncated `message`; tokens are
never included. The same error data is available to the owner via `/errors`
in Telegram, and health via `/status`.

## Conventions

- ESM only (`"type": "module"`), no TypeScript, no build step for source.
- Audio content types live in `AUDIO_CONTENT_TYPES` (`src/services/audio.js`).
  Add a format there (and to `detectAudioExtension`) rather than at a call site.
- Keep the module split: `routes/` (HTTP shaping), `services/` (providers and
  parsing), `jobs/` (pipelines), `db/` (queries for jobs and drafts), `lib/` (primitives).
- Add tests next to the behaviour they cover; mocks live in `tests/harness.js`.
- Update `docs/` in the same change when routes, schema, env vars, or commands
  change.
