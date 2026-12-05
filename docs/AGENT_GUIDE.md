# Sonora — Agent Guide

Canonical working context for any coding agent. Read this first, then open the
specialized file you need: `ARCHITECTURE.md`, `DEVELOPMENT.md`, `OPERATIONS.md`.

**Rule zero:** source code and configuration override this document. If they
disagree, inspect the implementation, then fix the document in the same change.

## 1. What this repository is

One product with two halves in one Git repository:

| Half | What it is | Where |
|---|---|---|
| Public player | Static HTML/CSS/vanilla JS music player. No build step. | `index.html`, `css/`, `js/` (no `audio/` directory exists; there is no static catalog fallback) |
| Audio Studio | Unified Web Audio DSP engine + pure DSP helpers | `js/eq.js`, `js/dsp.js`, `css/eq.css`, `tests/` |
| PWA | Manifest, icons, app-shell service worker | `manifest.webmanifest`, `sw.js`, `icons/` |
| Desktop and mobile | Tauri 2 shell: Windows portable EXE, four Android APKs, native Arch package, DEB, AppImage (CI-built; see OPERATIONS §15) | `src-tauri/`, `scripts/stage-desktop.mjs` |
| Cloud backend | Cloudflare Worker that ingests audio from owner Telegram DMs, stores it in Dropbox, cleans metadata with Workers AI, and publishes a catalog. | `cloud/worker/` |
| Telegram management | The only management interface: persistent menu, commands, draft review, Dropbox connect/verify/disconnect, status and error reports. | Telegram bot (see `cloud/worker/src/routes/telegram.js`) |
| Technical docs | The only project documentation directory. | `docs/` |

The player reads `GET /api/manifest.json` from the Worker configured
in `window.SONORA_API`. There is no static catalog fallback: no
`audio/` directory and no `audio/manifest.json` exist in this tree,
and the service-worker and staging tests assert that none is
staged or cached. Correction (verified in `loadManifest()` and in
the player source): when a remote request *succeeds* but returns
zero tracks, the player shows an empty catalog; when the request
fails, it shows an unavailable state. No bundled or demo catalog
is ever shown. This behaviour is preserved, not changed.

### Product boundaries (do not silently expand)

- The player stays framework-free and build-free. Do not add a bundler.
- The Worker is the only place that talks to Telegram, Dropbox, or Workers AI.
  Nothing provider-related belongs in the browser or in a build script.
- The Worker is independently buildable and deployable from `cloud/worker/`.
- D1 is the source of truth for catalog state. No commit-per-track, no generated
  manifest file in Git.
- Telegram is the only management interface. There is no web management UI,
  no browser upload path, and no channel/group ingestion. Do not re-add one.

### Explicit non-goals

- No monorepo toolchain, no workspace manager, no shared packages.
- No `ffmpeg`; Workers cannot run it. Duration/transcoding limits are documented,
  not worked around.
- No mandatory external AI provider. Workers AI metadata cleanup is the only
  AI step and must remain sufficient; the pipeline has no speech-to-text step
  and no lyrics step.

## 2. Directory map

```text
.
├── index.html              player shell, sets window.SONORA_API
├── css/                    styles.css (base), fixes.css, eq.css (equalizer)
├── js/                     data.js (catalog data), app.js (UI/logic),
│                           eq.js (Audio Studio engine), dsp.js (pure DSP),
│                           id3.js (browser ID3 reader)
├── manifest.webmanifest    PWA manifest (relative scope/start_url)
├── sw.js                   app-shell service worker (never caches media or
│                           API responses beyond the manifest fallback)
├── icons/                  PWA/desktop icons (generated PNGs)
├── tests/                  frontend node:test suites (DSP + wiring + manifest
│                           contract + service worker)
├── src-tauri/              Tauri 2 shell (Windows portable EXE, Android APKs, Linux Arch/DEB/AppImage; see OPERATIONS §15)
├── scripts/stage-desktop.mjs  copies only player files into desktop/dist
├── (no audio/ directory: no static catalog fallback exists)
├── cloud/worker/
│   ├── src/index.js        fetch / queue / scheduled entrypoints
│   ├── src/routes/         public.js, telegram.js, media.js, health.js,
│   │                       preview.js, dropbox.js
│   ├── src/services/       telegram, dropbox, storage, audio, tags,
│   │                       metadata, ai, drafts, menus, preview, errors,
│   │                       owner
│   ├── src/jobs/           draftImport.js (draft pipeline + publish/discard),
│   │                       ordering.js (per-owner sequencing),
│   │                       cleanup.js (deletion)
│   ├── src/db/             jobs.js (durable job store), drafts.js
│   ├── src/lib/            http.js, crypto.js, ids.js, origin.js
│   ├── migrations/         0001_init.sql + 0002_dropbox_only.sql +
│   │                       0003_drafts.sql + 0004_direct_upload_drafts.sql
│   │                       (legacy, retained) + 0005_telegram_only.sql
│   ├── tests/              node:test suites + harness.js (D1 shim) + fixtures.js
│   ├── .dev.vars.example   local secret/variable template (placeholders only)
│   ├── package.json        wrangler scripts
│   └── wrangler.jsonc      bindings, queue + DLQ, cron, vars (no assets binding)
├── docs/                   this file + ARCHITECTURE + DEVELOPMENT + OPERATIONS
├── .github/workflows/      GitHub Pages deployment + Cloudflare production deploy + desktop/mobile packaging (arch-linux, linux-deb-appimage, windows, android, cargo-lock)
├── AGENTS.md               pointer to this file
├── README.md               English overview
├── README-fa.md            Persian overview
└── LICENSE                 MIT (© MHDLabs)
```

## 3. Where to look before changing a feature

| Change | Read first |
|---|---|
| Player UI, routing, playback | `js/app.js`, then `js/data.js` for catalog shape |
| Catalog entries | the Worker manifest only (`cloud/worker/src/routes/public.js`); there is no static catalog file |
| Equalizer / Web Audio | `js/eq.js`, `js/dsp.js`, `css/eq.css` |
| Audio Studio / PWA / desktop and mobile | `docs/ARCHITECTURE.md` §13, `docs/OPERATIONS.md` §15 |
| Browser ID3 tags or cover art | `js/id3.js` (mirrors `cloud/worker/src/services/tags.js` semantics) |
| API surface | `cloud/worker/src/index.js` — every route is registered there |
| Public catalog payload | `src/routes/public.js` (`toManifestTrack`, `getManifest`) |
| Draft import pipeline | `src/jobs/draftImport.js` (`processDraft`, `publishDraft`, `discardDraft`) |
| Per-owner ordering | `src/jobs/ordering.js`, `src/db/drafts.js` |
| Deletion/cleanup | `src/jobs/cleanup.js` + `markDeleted` |
| Telegram intake, menu, commands | `src/routes/telegram.js`, `src/services/telegram.js`, `src/services/menus.js` |
| Draft preview text, callbacks, edits | `src/services/drafts.js` |
| Metadata rules, AI cleanup | `src/services/metadata.js`, `src/services/tags.js`, `src/services/ai.js` |
| Signed draft preview | `src/services/preview.js`, `src/routes/preview.js` |
| Error codes | `src/services/errors.js` |
| Owner allowlist | `src/services/owner.js` |
| Storage consistency | `src/services/storage.js`, table `track_storage` |
| Dropbox accounts, OAuth | `src/services/dropbox.js`, `src/routes/dropbox.js`, table `dropbox_accounts` |
| Diagnostics | `src/routes/health.js` |
| Schema | `cloud/worker/migrations/*.sql` |
| Deploy/config | `cloud/worker/wrangler.jsonc`, `OPERATIONS.md` |

## 4. Invariants that must not be broken

1. **Catalog visibility is one SQL predicate.** `GET /api/manifest.json` returns
   only tracks with `status='ready' AND deleted_at IS NULL AND dropbox_path IS
   NOT NULL`. Deletion flips status to `deleting` *before* storage cleanup, so
   the manifest drops the track immediately.
2. **Queue messages carry identifiers only** (`{ jobId, trackId }` / `{ jobId,
   draftId }`). Audio never travels through Queues.
3. **Ordering lives in D1**, not in Queue order: `owner_sequences.last_sequence`
   is incremented atomically per owner at draft creation and stored as
   `drafts.owner_sequence`. The queue consumer peeks before claiming and
   retries after 60 s without claiming or failing when an earlier unfinished
   draft (`received`/`downloading`/`processing`) from the same owner exists.
   Failed drafts do **not** block later drafts; they are retried only by an
   explicit Retry from `/queue`.
4. **Idempotency keys are durable.** `telegram_updates.update_id` (PK),
   `drafts.idempotency_key` UNIQUE (`telegram:{update_id}`),
   `drafts(telegram_chat_id, telegram_message_id)` UNIQUE,
   `track_storage(track_id, provider, object_key)` (PK), guarded draft
   transitions, and job leases make at-least-once delivery safe. Do not weaken
   these constraints.
5. **Publish only after explicit approval.** A draft reaches `ready` only via
   `publishDraft` from `awaiting_review`, and only when title, artist, and a
   known (integer) duration exist and the track has a Dropbox path. The
   request body is never a source of publish data.
6. **Unknown duration is `NULL`, never `0`.** There is no minimum-duration
   rejection: short audio is accepted. An unknown duration blocks publishing
   (see invariant 5) and the owner cannot edit duration — it is not a draft
   field — so such a draft can only be retried or discarded.
7. **Owner allowlist, fail closed.** Management is owner DMs only:
   `TELEGRAM_OWNER_IDS` (comma-separated numeric user ids, read at request
   time) must be set and valid or nobody is an owner. Non-private updates
   (groups, channels) are recorded as ignored, answered with 200, and get no
   reply. Non-owners get only a generic refusal; no draft or library detail
   ever leaks to them.
8. **Drafts never auto-publish.** Callback data carries ids and actions only,
   never values, and is always re-validated: the draft is re-fetched from D1,
   the sender must be on the allowlist and be the draft's owner, and the
   current state must allow the action. Every callback is answered.
   Provenance labels are facts: `ai-suggested` appears only when the AI
   cleanup actually changed or suggested a value.
9. **AI cleanup is conservative.** `cleanMetadataWithAi` cleans all six
   metadata fields (title, artist, album, year, genre, language), validates
   each field independently, preserves Persian/Unicode, and never invents a
   year: an AI-suggested year for a missing year is accepted only when the
   same year appears in the filename/caption evidence. AI failure never fails
   an import: deterministic values are kept and `ai_metadata_failed` is
   recorded. Note the boundary: the draft document and the published track
   row carry only title/artist/album/year/genre — the cleaned `language`
   value is not carried into them.
10. **No speech-to-text, no lyrics step.** Embedded lyrics are not extracted,
    stored, or served, and no lyrics endpoint exists. The `lyrics` table and
    the `drafts.lyrics` column are retained unused by migration 0005; do not
    describe them as deleted and do not build on them.
11. **Model IDs are configuration**, not code constants: `METADATA_MODEL` env
    override, default `DEFAULT_METADATA_MODEL` in `src/services/ai.js`. Verify
    availability in the Workers AI catalog before changing the default.
12. **Audio content types come from one place**: `detectAudioExtension()` +
    `audioContentType()` in `src/services/audio.js`. Never hard-code a content
    type at an upload site.
13. **Secrets never enter responses, logs, or the repo.** Health output is
    secret-free by design and asserted by a test.
14. **Object keys are derived from track IDs**, never from editable titles:
    `/SONORA/audio/{id}/original.{ext}` and `/SONORA/covers/{id}/cover.{ext}`.
    Uploads use `overwrite` mode, so a retried import writes the same path
    and is idempotent.
15. **Disconnect never deletes files.** Disconnecting a Dropbox account
    disables it and invalidates its stored tokens; stored files and
    `track_storage` rows are untouched, and media serving returns 503 for a
    disconnected account while its objects remain.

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
At most 2000 tracks, ordered by `ready_at DESC, id DESC`.

Signed draft preview: `GET /api/preview/{draftId}[/cover]?exp=&sig=`, HMAC over
`draftId:ownerId:exp` with a key derived from `TELEGRAM_WEBHOOK_SECRET`,
expiring after at most one hour. Every failure answers the same generic 404.
Published/discarded drafts and legacy browser-upload drafts never serve here.

`GET /api/health` (public, CORS, no auth) returns
`{ environment: 'deployed-worker', checked_at, owner_configured, ai_model,
checks[] }`, where each check is `{ name, ok, detail|error, checked_at }` with
`name` ∈ `d1 | telegram | workers_ai | dropbox | queues`.

Error shape for every failure: `{ "error": { "code": "...", "message": "..." } }`.

## 6. Build and test

```bash
cd cloud/worker
npm install
npm test                     # node --test tests/*.test.js, no network, D1 via node:sqlite
npm run build                # wrangler deploy --dry-run --outdir=.wrangler/dry-run
```

```bash
node --test tests/*.test.js  # frontend suites, from the repository root
```

Requires Node with `node:sqlite` (22.5+; developed on 26.x). Tests are local and
mocked: passing them does **not** prove Telegram, Dropbox, or Workers AI
connectivity. See `DEVELOPMENT.md` for details and `OPERATIONS.md` for real
verification.

## 7. Security and data-integrity rules

- Never commit `.dev.vars`, real tokens, stored media files, or D1 dumps.
- Never log tokens; `logError`/`console.error` payloads are category+message only.
- Dropping or reordering tracks in Git is fine; **do not** delete
  stored media or D1 data as part of a refactor. (There is no
  `audio/manifest.json` in this tree; the catalog lives only in D1
  and is served by the Worker.)
- Deletion is idempotent and asynchronous; a row in `status='deleting'` is not
  deleted. Cleanup retries come from the cron and from re-running cleanup for
  `deleting` tracks; there is no web retry action.
- Any schema change needs a new numbered migration; never edit an applied
  migration in place on a deployed database.

## 8. Known limitations (verified in code)

- The owner allowlist is configured by secret; there is no discovery, so an
  operator must know the owner's numeric Telegram user id. A group or channel
  can never import: non-private updates are ignored.
- `settings` table exists and is unused.
- `retryCleanup` is exported but not called by any route or by the cron (the
  cron calls `cleanupTrack` directly for `deleting` tracks).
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
  Unparseable containers resolve to `duration: null` and therefore block
  publishing unless Telegram reported a duration. Tag extraction covers
  ID3v2, FLAC, M4A/MP4, OGG Vorbis/Opus, and WAV; cover art must be
  JPEG/PNG verified by magic bytes, ≤ 512 KiB and ≤ 4000 px per side.
- Telegram Bot API downloads are capped at 20 MB; files over the cap are
  refused honestly and never downloaded. There is no other upload path of
  any kind.
- Dropbox quota data is only refreshed when an account health check runs, so
  `pickAccount` can select an account whose stored quota is stale.
- Health `dropbox` check verifies each enabled account live via
  `checkAccount` (refreshing quota and identity); disabled accounts are
  reported as disabled without a network call.
- No live deploy, Dropbox, Telegram, or playback verification was done from
  this environment for the Telegram-only refactor; end-to-end verification
  remains the owner's step (see OPERATIONS §17).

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
