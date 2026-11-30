# Sonora — Agent Guide

Canonical working context for any coding agent. Read this first, then open the
specialized file you need: `ARCHITECTURE.md`, `DEVELOPMENT.md`, `OPERATIONS.md`.

**Rule zero:** source code and configuration override this document. If they
disagree, inspect the implementation, then fix the document in the same change.

## 1. What this repository is

One product with two halves in one Git repository:

| Half | What it is | Where |
|---|---|---|
| Public player | Static HTML/CSS/vanilla JS music player. No build step. | `index.html`, `css/`, `js/`, `audio/` |
| Audio Studio | Unified Web Audio DSP engine + pure DSP helpers | `js/eq.js`, `js/dsp.js`, `css/eq.css`, `tests/` |
| PWA | Manifest, icons, app-shell service worker | `manifest.webmanifest`, `sw.js`, `icons/` |
| Desktop | Tauri 2 scaffolding (unbuilt; see OPERATIONS) | `src-tauri/`, `scripts/stage-desktop.mjs` |
| Cloud backend | Cloudflare Worker that ingests audio from Telegram, stores it, derives metadata/lyrics, and publishes a catalog. | `cloud/worker/` |
| Admin UI | Static SPA served by the same Worker from `cloud/worker/public/admin/`. | `cloud/worker/public/admin/` |
| Technical docs | The only project documentation directory. | `docs/` |

The player reads `GET /api/manifest.json` from the Worker when
`window.SONORA_API` is set; otherwise it reads the static `audio/manifest.json`,
which is an intentionally empty fallback. Correction (verified in
`loadManifest()`): when a remote request *succeeds* but returns zero tracks,
the player returns early and does **not** then fetch the static file; the
static file is fetched only when the remote request fails. An empty remote
catalog therefore stays empty. This behaviour is preserved, not changed.

### Product boundaries (do not silently expand)

- The player stays framework-free and build-free. Do not add a bundler.
- The Worker is the only place that talks to Telegram, Dropbox, Workers AI, or
  Groq. Nothing provider-related belongs in the browser or in a build script.
- The Worker is independently buildable and deployable from `cloud/worker/`.
- D1 is the source of truth for catalog state. No commit-per-track, no generated
  manifest file in Git.

### Explicit non-goals

- No monorepo toolchain, no workspace manager, no shared packages.
- No `ffmpeg`; Workers cannot run it. Duration/transcoding limits are documented,
  not worked around.
- No mandatory Groq dependency. Cloudflare Workers AI is the default and must
  remain sufficient.

## 2. Directory map

```text
.
├── index.html              player shell, sets window.SONORA_API
├── css/                    styles.css (base), fixes.css, eq.css (equalizer)
├── js/                     data.js (catalog data), app.js (UI/logic),
│                           eq.js (Audio Studio engine), dsp.js (pure DSP),
│                           id3.js (browser ID3 reader)
├── manifest.webmanifest    PWA manifest (relative scope/start_url)
├── sw.js                   app-shell service worker (never caches media/admin)
├── icons/                  PWA/desktop icons (generated PNGs)
├── tests/                  frontend node:test suites (DSP + wiring)
├── src-tauri/              Tauri 2 scaffolding (desktop shell, unbuilt)
├── scripts/stage-desktop.mjs  copies only player files into desktop/dist
├── audio/manifest.json     static fallback catalog (starts empty)
├── cloud/worker/
│   ├── src/index.js        fetch / queue / scheduled entrypoints
│   ├── src/routes/         public.js, admin.js, telegram.js, media.js, health.js
│   ├── src/services/       telegram, dropbox, storage, audio, tags, transcribe,
│   │                       lyrics, metadata, ai
│   ├── src/jobs/           import.js (pipeline), cleanup.js (deletion)
│   ├── src/db/jobs.js      durable job store (claim/finish/fail)
│   ├── src/lib/            http.js, auth.js, crypto.js, ids.js
│   ├── migrations/         0001_init.sql + 0002_dropbox_only.sql + 0003_drafts.sql + 0004_direct_upload_drafts.sql (D1 schema)
│   ├── tests/              node:test suites + harness.js (D1 shim) + fixtures.js
│   ├── public/admin/       admin SPA (index.html, admin.js) — served by Worker
│   ├── .dev.vars.example   local secret/variable template (placeholders only)
│   ├── package.json        wrangler scripts
│   └── wrangler.jsonc      bindings, assets, cron, vars
├── docs/                   this file + ARCHITECTURE + DEVELOPMENT + OPERATIONS
├── .github/workflows/      GitHub Pages deployment
├── AGENTS.md               pointer to this file
├── README.md               English overview
├── README-fa.md            Persian overview
└── LICENSE                 MIT (© MHDLabs)
```

## 3. Where to look before changing a feature

| Change | Read first |
|---|---|
| Player UI, routing, playback | `js/app.js`, then `js/data.js` for catalog shape |
| Static catalog entries | `audio/manifest.json`, `js/data.js` header comment |
| Equalizer / Web Audio | `js/eq.js`, `js/dsp.js`, `css/eq.css` |
| Audio Studio / PWA / desktop | `docs/ARCHITECTURE.md` §13, `docs/OPERATIONS.md` §15 |
| Browser ID3 tags or cover art | `js/id3.js` (mirrors `cloud/worker/src/services/tags.js` semantics) |
| API surface | `cloud/worker/src/index.js` — every route is registered there |
| Public catalog payload | `src/routes/public.js` (`toManifestTrack`, `getManifest`) |
| Import pipeline | `src/jobs/import.js` (7 ordered stages) |
| Deletion/cleanup | `src/jobs/cleanup.js` + `markDeleted` |
| Telegram intake | `src/routes/telegram.js`, `src/services/telegram.js` |
| Lyrics/transcription | `src/services/transcribe.js`, `lyrics.js`, `src/jobs/import.js` |
| Metadata rules | `src/services/metadata.js`, `src/services/tags.js` |
| Auth / sessions / CSRF | `src/lib/auth.js`, `src/lib/crypto.js`, `src/lib/http.js` |
| Admin API | `src/routes/admin.js` |
| Admin UI | `cloud/worker/public/admin/admin.js` |
| Storage consistency | `src/services/storage.js`, table `track_storage` |
| Dropbox accounts | `src/services/dropbox.js`, table `dropbox_accounts` |
| Diagnostics | `src/routes/health.js` |
| Schema | `cloud/worker/migrations/*.sql` |
| Deploy/config | `cloud/worker/wrangler.jsonc`, `OPERATIONS.md` |

## 4. Invariants that must not be broken

1. **Catalog visibility is one SQL predicate.** A track leaves
   `/api/manifest.json` the moment its status is not `ready` or `deleted_at` is
   set. Deletion flips status to `deleting` *before* storage cleanup.
2. **Queue messages carry identifiers only** (`{ jobId, trackId }`). Audio never
   travels through Queues.
3. **Ordering lives in D1**, not in Queue order: `sources.last_sequence` is
   incremented atomically per chat; `tracks(source_id, source_sequence)` is unique.
4. **Idempotency keys are durable.** `telegram_updates.update_id` (PK),
   `tracks(telegram_chat_id, telegram_message_id)` (UNIQUE),
   `track_storage(track_id, provider, object_key)` (PK) and job leases make
   at-least-once delivery safe. Do not weaken these constraints.
5. **Publish only when required storage is `stored`** (`allStored(db, id, ['audio'])`)
   and title, artist, and a non-null duration exist.
6. **Unknown duration is `NULL`, never `0`.** Such tracks stay `needs_review`.
7. **Sources are allowlist-only.** A Telegram chat can import music only after an
   administrator registers it (`POST /api/admin/sources`). Unknown chats are
   acknowledged with `200 { ignored: 'source_unknown' }` and produce no source
   row, track, job, or queue message. Disabled sources behave the same way with
   `ignored: 'source_disabled'`. Both checks read D1, and the sequencing UPDATE
   repeats `AND enabled = 1`, so a concurrent disable cannot start an import.
   The webhook never enrolls a chat on its own and makes no Telegram API call for
   source discovery.
8. **Drafts never auto-publish.** An owner DM creates a `drafts` row that
   waits in `awaiting_review` until the owner presses Approve; only then
   does the track become `ready`. The owner allowlist is
   `TELEGRAM_OWNER_IDS` and fails closed when unset or malformed.
   Callback data is never trusted: re-fetch the draft, re-check
   ownership and state. Provenance labels are facts: `ai-suggested`
   appears only when an AI suggestion actually exists.
9. **Lyrics timing is immutable.** Cleanup models return text per segment id;
   timings are merged back from the original transcription. Plain lyrics are
   never presented as synchronized.
10. **`manual_override = 1` blocks automated lyric writes** (enforced by the
   `ON CONFLICT ... WHERE lyrics.manual_override = 0` clause).
11. **Model IDs are configuration** (`CF_WHISPER_MODEL`, `CLEANUP_MODEL`,
    `METADATA_MODEL`), not code constants. Defaults live in `src/services/ai.js`.
12. **Audio content types come from one place**: `detectAudioExtension()` +
    `audioContentType()` in `src/services/audio.js`. Never hard-code a content
    type at an upload site.
13. **Secrets never enter responses, logs, or the repo.** Health output is
    secret-free by design and asserted by a test.
13. **Admin auth is server-side**: HttpOnly session cookie, hashed tokens in D1,
    CSRF double-submit bound to the session row, origin allowlist.
14. **Object keys are derived from track IDs**, never from editable titles.

## 5. Key data contracts

`GET /api/manifest.json` (CORS, public, generated — not stored in Git):

```json
{
  "_readme": "Generated from D1. Do not edit by hand.",
  "generated_at": "ISO-8601",
  "tracks": [
    {
      "id": "uuid",
      "file": "<PUBLIC_WORKER_URL>/api/media/<id>",
      "title": "…",
      "artist": "…",
      "album": "…",
      "year": 2026,
      "genre": "…",
      "duration": "3:20",
      "cover": "<PUBLIC_WORKER_URL>/api/media/<id>/cover | null"
    }
  ]
}
```

The player consumes exactly these keys in `mergeManifestTrack` (`js/app.js`).
Adding fields is safe; renaming or removing `id`/`file`/`title`/`artist` is not.

`GET /api/tracks/:id/lyrics` returns
`{ track_id, source, format, status, text, segments }` where `source` ∈
`embedded|generated|manual|none` and `format` ∈ `plain|line|word`. Only for
`ready`, non-deleted tracks; `404` otherwise.

Error shape for every failure: `{ "error": { "code": "...", "message": "..." } }`.

## 6. Build and test

```bash
cd cloud/worker
npm install
npm test                     # node:test, no network, D1 via node:sqlite
npm run build                # wrangler deploy --dry-run --outdir=.wrangler/dry-run
```

Requires Node with `node:sqlite` (22.5+; developed on 26.x). Tests are local and
mocked: passing them does **not** prove Telegram, Dropbox, Workers AI, or Groq
connectivity. See `DEVELOPMENT.md` for details and `OPERATIONS.md` for real
verification.

## 7. Security and data-integrity rules

- Never commit `.dev.vars`, real tokens, stored media files, or D1 dumps.
- Never log tokens; `logError`/`console.error` payloads are category+message only.
- Dropping or reordering tracks in Git is fine; **do not** delete
  `audio/manifest.json` entries or stored media/D1 data as part of a refactor.
- Deletion is idempotent and asynchronous; a row in `status='deleting'` is not
  deleted. Cleanup retries come from the cron and the admin Retry action.
- Any schema change needs a new numbered migration; never edit
  `0001_init.sql` in place on a deployed database.

## 8. Known limitations (verified in code)

- `sources.enabled` is enforced by the webhook, and registration is explicit:
  unknown chats answer `{ ok: true, ignored: "source_unknown" }` and store
  nothing. There is no auto-discovery, so an operator must know the chat id.
- `settings` table exists and is unused.
- `retryCleanup`, `telegram.getChatMember`, and `telegram.deleteWebhook` are
  exported but not called by any route.
- `js/data.js` ships with empty `ARTISTS`/`ALBUMS`/`PLAYLISTS`/`CHARTS`
  arrays: pages that reference ids such as `ms` render placeholder
  ("No album" / "Unknown artist") content until real catalog data arrives
  through the Worker manifest or `data.js`. The footer "fictional demo"
  wording describes invented editorial content, not a bundled catalog.
- The Audio Studio engine has no AudioWorklet path by design (native nodes
  only); dual-deck/crossfade is deferred (see ARCHITECTURE §13). Browser
  playback, DSP and PWA behaviour were verified only by static checks,
  unit tests and HTTP smoke tests in this environment — no browser run
  was available, so console/visual playback verification is still open.
- Duration probing covers MP3, FLAC, M4A, OGG/Opus, and WAV (frame walk,
  STREAMINFO, `mvhd`, last-page granule position, and data size / byte rate).
  Unparseable containers resolve to `duration: null` and therefore
  `needs_review` unless Telegram reported a duration. Tag extraction covers
  ID3v2, FLAC, M4A/MP4, OGG Vorbis/Opus, and WAV; cover art must be
  JPEG/PNG verified by magic bytes, ≤ 512 KiB and ≤ 4000 px per side.
- `TRANSCRIBE_ON_IMPORT` is opt-out (`false` disables automatic transcription).
  Embedded SYLT/USLT lyrics are still extracted when it is `false`. Unidentified
  containers (`bin`) are never sent to Whisper.
- Telegram Bot API downloads are capped at 20 MB; files over the cap are
  refused and owners are pointed at the admin direct-upload page
  (`/admin/`, up to 100 MiB, streamed via Dropbox upload sessions).
- Dropbox quota data is only refreshed when an account health check runs, so
  `pickAccount` can select an account whose stored quota is stale.
- Health `dropbox` check verifies each enabled account live via
  `checkAccount` (refreshing quota and identity); disabled accounts are
  reported as disabled without a network call.

## 9. Documentation duties

When you change architecture, routes, schema, env vars, or commands, update the
matching file in `docs/` in the same commit. Keep one source of truth:

- `AGENT_GUIDE.md` — orientation, invariants, contracts, limitations.
- `ARCHITECTURE.md` — real component/data flows, states, guarantees.
- `DEVELOPMENT.md` — commands and local workflow.
- `OPERATIONS.md` — deploy, bindings, secrets, recovery, troubleshooting.

Do not add another `docs/`, `documentation/`, or per-subsystem README. Do not
duplicate the architecture text into `README.md` or into agent instruction files.

## 10. Before you assume

Run these when a change looks surprising:

```bash
git status --short
grep -rn "pattern" cloud/worker/src
cd cloud/worker && npm test
```

If a documented behaviour cannot be reproduced in the current source, the
documentation is wrong — fix it, and say so in the change description.
