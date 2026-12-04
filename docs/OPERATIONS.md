# Operations

Deployment and runtime reference for the cloud half. Every step runs against
Cloudflare or on the deployed Worker — never against a local machine that cannot
reach Telegram. Management of a deployed Worker happens only in Telegram;
there is no web management interface to open.

## 0. Verification vocabulary

Use these terms precisely; they are not interchangeable.

| Statement | What it actually means |
|---|---|
| local tests passed | `npm test` in `cloud/worker`, all providers mocked, D1 via `node:sqlite` |
| bundle builds | `npm run build` (`wrangler deploy --dry-run`) succeeded |
| provider connectivity verified | `GET /api/health` on the deployed Worker returned `ok` for that provider |
| production end-to-end verified | a real file went Telegram → Dropbox → `status='ready'` → present in `/api/manifest.json` → playable with seeking in the player |

Only the first two are covered by this repository's automated checks.

## 1. Required resources and bindings

Bindings declared in `cloud/worker/wrangler.jsonc`:

| Binding | Type | Name |
|---|---|---|
| `DB` | D1 | `sonora-cloud` (`migrations_dir: migrations`) |
| `IMPORT_QUEUE` | Queue producer | `sonora-import` |
| consumer | Queue | `sonora-import` → DLQ `sonora-import-dlq`, batch 5, timeout 30 s, `max_retries` 3 |
| `AI` | Workers AI | — |
| cron | Trigger | `*/15 * * * *` |

There is no assets binding and no storage binding. Create the resources once:

```bash
cd cloud/worker
npx wrangler d1 create sonora-cloud
npx wrangler queues create sonora-import
npx wrangler queues create sonora-import-dlq
```

Put the returned D1 `database_id` into `wrangler.jsonc` (the config already
carries the provisioned id — verify it matches the dashboard). Storage is
Dropbox-only: no bucket or storage binding is created. Names must match the
config.

## 2. Migrations

```bash
cd cloud/worker
npm run migrate:remote
```

Five migrations exist: `migrations/0001_init.sql`,
`migrations/0002_dropbox_only.sql`, `migrations/0003_drafts.sql`,
`migrations/0004_direct_upload_drafts.sql`, and
`migrations/0005_telegram_only.sql`. Together they create `admins`,
`sessions`, `sources`, `telegram_updates`, `tracks`, `track_storage`, `jobs`,
`lyrics`, `dropbox_accounts`, `oauth_states`, `audit_log`, `error_log`,
`settings`, plus (in 0005) `owner_sequences` and `pending_edits`.

- Migration 0002 restricts `track_storage.provider` to `'dropbox'`, adds
  the `object_type`/account/content-type columns, drops the legacy
  `audio_key`/`cover_key` columns, and adds the Dropbox cover columns
  and account-identity columns.
- Migration 0004 widens the `drafts.source` CHECK to admit the legacy
  browser-upload source value. It rebuilds the table with no other change
  and preserves existing rows. No current code path creates such drafts.
- Migration 0005 is additions only: `owner_sequences` +
  `drafts.owner_sequence`, the `pending_edits` table, `owner_id`/`chat_id`/
  `purpose`/`used_at` columns on `oauth_states`, and `error_log.code`.
  Nothing is dropped and no existing constraint is altered; legacy tables
  and columns are retained unused (see §14).

The catalog starts empty; `GET /api/manifest.json` returns
`{"tracks": []}` until a track is `ready`.

Never edit an applied migration. Add `0006_*.sql` (or the next free number).

## 3. Non-secret variables (`vars`)

| Var | Default in repo | Meaning |
|---|---|---|
| `PUBLIC_WORKER_URL` | deployed Worker origin | Deployed Worker origin, no trailing slash. Used for webhook registration, the Dropbox redirect URI, and as the origin prefix for manifest `file`/`cover` URLs. |
| `ALLOWED_ORIGINS` | `https://mhdlabs.github.io` | Comma-separated exact origins allowed CORS headers on public GET routes. |
| `METADATA_MODEL` | *(not set)* | Optional Workers AI model override for metadata cleanup. When unset, the default in `src/services/ai.js` is used. |

No other variables exist. In particular there is no variable for any other
AI provider, no storage URL variable (the manifest points at the Worker
media endpoints `/api/media/{id}`), and no feature flag for optional
pipeline stages. Model IDs change; verify availability in the Workers AI
catalog before changing the default, then check `workers_ai` in
`/api/health`.

## 4. Secrets

Six secrets, set as Worker secrets (never as `vars`, never committed):

```bash
cd cloud/worker
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET    # 16+ random chars, enforced
npx wrangler secret put TELEGRAM_OWNER_IDS         # comma-separated numeric Telegram user ids; fail closed when unset
npx wrangler secret put DROPBOX_APP_KEY
npx wrangler secret put DROPBOX_APP_SECRET
npx wrangler secret put TOKEN_ENCRYPTION_KEY       # any long random string (SHA-256 → AES-GCM key)
```

Generate random values with `openssl rand -base64 32`. `.dev.vars.example`
holds placeholders only; a real `.dev.vars` is git-ignored.

For `wrangler dev`, copy `.dev.vars.example` to `.dev.vars` and fill it with
placeholder values for local work. Never commit it, and do not use live
credentials in local development (see DEVELOPMENT.md).

## 5. Deploy

### CI deploy (normal path)

`.github/workflows/cloudflare-production.yml` is one file that behaves
differently by repository identity — there is no `pull_request_target`,
and production secrets are referenced only inside the deploy job:

- **Pull requests (any repository)** — the test job only: frontend
  suites (`node --test tests/*.test.js`), Worker install + Worker
  suites, then `npm run build` (wrangler dry-run bundle check). No
  secrets are reachable.
- **Fork (`MHDLabs/sonora`)** — pushes to `main` and manual dispatch
  also run the test job only. The deploy job requires
  `github.repository == 'Mr-A01/sonora'`, so the fork can never deploy
  Production, apply remote D1 migrations, or call Telegram `setWebhook`.
  The fork is for development, validation, and PRs only.
- **Upstream (`Mr-A01/sonora`)** — a push to `main`, or a manual
  dispatch from `main`, runs the full pipeline in order: (1) secret
  validation, (2) tests + build (via the test job), (3) remote D1
  migrations, (4) Worker deploy, (5) Telegram webhook registration,
  (6) webhook verification via `getWebhookInfo`, (7) `/api/health`
  check, (8) `/api/manifest.json` check, (9) a report of the deployed
  URL + commit. Each stage is a separate step; a final `if: always()`
  summary names exactly which stage failed and fails the run — a later
  smoke-test failure is never reported as success.

Production deployment requires the secrets in the `Mr-A01/sonora`
repository settings: `CLOUDFLARE_API_TOKEN` plus the six application
secrets in §4. `CLOUDFLARE_ACCOUNT_ID` is non-secret configuration set
in the deploy job env. Do not configure production secrets on the
fork; the fork workflow never reads them.

### Manual workflow-file application (required before the next deploy)

Workflow files cannot be pushed through the snapshot route used for
the code, so the copy on the fork remote still has the old workflow —
the one that required the obsolete `ADMIN_BOOTSTRAP_TOKEN` (and
`GROQ_API_KEY`) and tried to deploy from the fork, which is why the
latest fork run failed at secret validation. The committed file in
this repository additionally removes those secrets, narrows webhook
registration to `message` + `callback_query`, gates deployment on
upstream repository identity, fixes the health-check origin extraction,
and splits the smoke tests into separately named stages with a
stage-naming summary. Before the fork validation can pass, the owner
must apply the committed file manually to the fork: copy the committed
`.github/workflows/cloudflare-production.yml` from this repository
over the remote copy (GitHub web UI: open the file on the `main`
branch → Edit → replace the entire contents → Commit directly to
`main`; or push from a local checkout) and confirm the obsolete
secrets are gone, the deploy `if:` checks `github.repository`, and
`allowed_updates` lists only `message` and `callback_query`. Merging
the PR then carries the same file into upstream `main`. Until the fork
copy matches, a run from the fork will use the old workflow. Do not
deploy from the fork.

### Manual deploy (owner's machine)

```bash
cd cloud/worker
npm run build      # optional dry run
npx wrangler deploy
```

### Two-step `PUBLIC_WORKER_URL` flow (required on a fresh setup)

The code refuses to build the Dropbox OAuth redirect URI or the Telegram
webhook URL from a placeholder, `http://`, or pathed value
(`validatePublicWorkerUrl` in `src/lib/origin.js` throws a clear error
naming the variable and the fix), so a wrong destination can never be
silently registered. On a fresh setup, deploy in two steps:

1. Deploy once with the placeholder. Capture the real origin from the
   deploy output (e.g. `https://sonora-cloud.<subdomain>.workers.dev`).
2. Set `PUBLIC_WORKER_URL` to that exact origin in `wrangler.jsonc`
   (https, no trailing slash, no path), commit, and redeploy.

Until step 2 is done, Dropbox **Connect** fails and webhook registration
fails with the same clear error, and the manifest `file`/`cover` URLs
carry the placeholder origin. Dropbox OAuth and webhook registration
require the real origin; nothing else needs it. Never invent or guess the
origin, and never commit a guessed value. On the current setup the real
origin is already set; this flow matters when the Worker is recreated
under a new origin.

### Rollback

Redeploy the previous commit (`git checkout <sha> && npx wrangler deploy`,
then restore the branch checkout). Migrations are additive and are never
edited after being applied, so a code rollback does not roll back the D1
schema or any D1 data (see §14 for what is retained). If the rollback
crosses a webhook-secret rotation, re-register the webhook afterwards
(see §6).

## 6. Telegram webhook and owner management

### Owner allowlist (required before the first import)

Set the owner allowlist as a secret before any DM ingestion can work:

```bash
npx wrangler secret put TELEGRAM_OWNER_IDS   # e.g. 123456789,987654321
```

`TELEGRAM_OWNER_IDS` is a comma-separated list of numeric Telegram user
ids, read at request time. When it is unset, empty, or malformed, DM
ingestion and draft callbacks are disabled for everyone (fail closed) —
there is no default owner. Non-owners who message the bot receive only a
generic refusal. Groups and channels can never import: non-private updates
are ignored with a `200` and no reply, and no registration step exists or
is needed. The webhook never enrolls anyone on its own.

### Webhook registration

The CI deploy job (§5) registers the webhook after every deploy: it calls
`setWebhook` with `url = <PUBLIC_WORKER_URL>/api/telegram/webhook`,
`secret_token = TELEGRAM_WEBHOOK_SECRET`,
`allowed_updates = ["message", "callback_query"]`, and
`drop_pending_updates: false`, then verifies with `getWebhookInfo` that
the registered URL matches. It refuses when the secret is shorter than 16
characters or `PUBLIC_WORKER_URL` is not a valid `https://` origin.

Manual fallback (owner's machine, secrets in environment, never pasted
into a command line that gets logged):

```bash
curl --fail --silent --show-error -X POST \
  "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H 'content-type: application/json' \
  -d "{\"url\": \"${PUBLIC_WORKER_URL}/api/telegram/webhook\", \"secret_token\": \"${TELEGRAM_WEBHOOK_SECRET}\", \"allowed_updates\": [\"message\", \"callback_query\"], \"drop_pending_updates\": false}"
```

Verification after registering:

1. `GET /api/health` → `telegram.ok === true` and `webhook_url` equals
   `<PUBLIC_WORKER_URL>/api/telegram/webhook`.
2. In Telegram, `/status` (owner only) shows the same report, including
   `Owner configured: yes`.
3. Send a real audio file in the owner DM. Expected: a receipt reply, then
   a preview message when the draft reaches `awaiting_review`.
4. `GET /api/manifest.json` contains the track only after approval, when
   it is `ready`.

If Telegram is unreachable from the Worker, `/api/health` reports
`telegram.ok === false` with the real error — do not assume success.

### Owner draft flow (approval required, nothing auto-publishes)

Flow: an owner sends an audio file in a private chat with the bot → a
draft is created and processed (download → tags/duration → Workers AI
metadata cleanup → Dropbox upload) → the owner receives one preview
message with per-field provenance and Approve / Edit metadata / Discard
buttons, plus a signed 1-hour preview link when one can be built. When a
cover image is embedded, the preview arrives as a photo with the same
text as its caption. During processing, one status message per draft is
edited in place on state transitions (Received, Validating, Queued,
Downloading, Processing metadata, Ready for review, Published, Failed);
nothing claims an upload or a publish until it succeeded. The 📥 Add
Music menu entry shows the import instructions (formats, 20 MB limit);
sending audio works with or without opening it. The ⚙️ Settings menu
entry shows true live configuration state (see ARCHITECTURE §4.3).
Approval is always explicit: only pressing Approve publishes the track
(`status='ready'`, visible in `/api/manifest.json`). Editing is a two-step
reply flow (field keyboard, then a reply value; `/cancel` stops it).
Discarding deletes the stored Dropbox objects. Failed drafts are retried
only from `/queue` (Retry button); a failed draft never blocks later
drafts from the same owner.

Limits that apply to drafts: Telegram Bot API downloads are capped at
about 20 MB — oversized files are refused with an honest message and
never downloaded, and there is no other upload path. There is no
minimum-duration rejection. A draft whose duration is unknown cannot be
approved (title, artist, and a known duration are required) and duration
is not an editable field, so such a draft can only be retried or
discarded. Draft state lives in the `drafts` table (migrations 0003 and
0005); see `docs/ARCHITECTURE.md` §4 for the state machine and the
Telegram UI.

## 7. Dropbox OAuth app

1. Create an app at <https://www.dropbox.com/developers/apps> — **Scoped access**,
   **Full Dropbox**. Full Dropbox is genuinely required: storage paths
   are absolute root-relative (`/SONORA/audio/{id}/…`,
   `/SONORA/covers/{id}/…`, shared across accounts, no path-root or
   namespace handling anywhere), and an App Folder app would nest files
   under `Apps/<app-name>/SONORA/…` where the Worker never looks. Access
   type generally **cannot be changed after app creation** — if the app
   for the production `DROPBOX_APP_KEY` is an App Folder app, a
   Business-API app, or otherwise wrong, the owner needs a **new app**
   (new key/secret, redirect URI registered on the new app, Worker
   secrets rotated by the owner, redeploy, re-authorize). Tokens are
   per-app; files under an old App Folder stay there. With zero connected
   accounts and no uploads yet, no D1 data is stranded — confirm before
   deleting the old app.
2. Permissions tab — enable **only** these four scopes and disable
   everything else, **especially every Team API permission**. The code
   requests no `scope` parameter, so Dropbox grants exactly what is
   enabled here; any enabled team scope makes Dropbox demand a
   work-account sign-in ("Please sign in with a work account") and blocks
   personal-account authorization. This was the production blocker:
   `files.content.write`, `files.content.read`, `files.metadata.read`,
   `account_info.read`. Team scopes that must be absent include
   `team_data.member`, `team_data.team_space`,
   `team_data.content.read/write`, `team_data.governance.*`,
   `team_info.read`, `members.read/write`, `groups.read/write`,
   `files.team_metadata.*`, and any other Team API permission; also no
   `sharing.*`, `file_requests.*`, or `contacts.*`. After unchecking,
   verify the saved list contains only the four scopes (the console
   auto-selects companions for some team scopes). Save changes — they do
   not affect already-issued tokens, so re-authorize afterwards via
   Telegram `/dropbox` → Connect. No Dropbox Business subscription is
   required.
3. Redirect URI — register **exactly**:
   `<PUBLIC_WORKER_URL>/api/dropbox/callback`
   (that is, `PUBLIC_WORKER_URL` + `/api/dropbox/callback`, with nothing
   appended). The Worker derives this same value from the validated
   origin; a mismatch fails the exchange.
4. Set `DROPBOX_APP_KEY` / `DROPBOX_APP_SECRET` as Worker secrets (§4).
5. In Telegram, the owner sends `/dropbox` → **Connect Dropbox**. The bot
   replies with an authorize URL bound to a single-use state (10-minute
   expiry, owner + chat bound). `token_access_type=offline` is requested;
   the refresh token is AES-GCM encrypted before it reaches D1. The
   browser callback answers only minimal plain text ("Dropbox connected.
   You can close this window.") and the owner is notified in Telegram.
   If the link expires or the state is unknown/replayed, the callback
   answers `400` and the owner retries with a fresh `/dropbox` command.
6. Run **Verify** on the account (`/dropbox` → Verify button) to populate
   health and quota. Quota is cached — account selection uses the last
   known values.

What `/dropbox` shows per account: a display status — `Disconnected`,
`Not verified`, `Healthy`, or `Needs reconnect` — plus quota used/total
when known and the last-verified time. **Disconnect** (with confirmation)
disables the account and invalidates its stored tokens; it **never
deletes Dropbox files and never touches `track_storage` rows**. Media
serving already returns 503 for disconnected accounts while leaving their
objects intact.

Additional accounts can be connected the same way; `pickAccount` chooses
the smallest-usage enabled account with room for the file. There is no
pooling of quotas across accounts.

## 8. Models

| Stage | Default | Config |
|---|---|---|
| Metadata cleanup | Workers AI `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | `METADATA_MODEL` (optional override; not set in `wrangler.jsonc`) |

Cleanup is the only AI stage. It cleans/normalizes all six metadata
fields, validates each field independently, preserves Persian/Unicode,
and never invents a release year (an AI-suggested year is accepted only
when the same year appears in the filename/caption evidence). A failed or
invalid AI result keeps the deterministic values, records
`ai_metadata_failed`, and never fails the import. The draft preview and
the published track carry title/artist/album/year/genre only (see
ARCHITECTURE §9). Verify the model id in the Workers AI catalog before
changing it, then check `workers_ai` in `/api/health`.

Conservative budget, centralized in `src/services/ai.js`: one AI call
per import, `max_tokens` 512, 20 s timeout, 500-character context cap,
no audio bytes sent. Timeouts, rate limits, unavailable capacity, and
daily quota exhaustion all fall back deterministically with no retries —
quota/capacity failures must never burn job attempts. The free Workers
AI Neurons allocation is finite; do not describe inference as unlimited.

## 9. Iranian network constraint (design-driving)

The maintainer cannot reliably reach `api.telegram.org` from their local
connection.

Consequences, which must be preserved:

- All provider calls happen inside the deployed Worker.
- Default development and testing require **no** access to Telegram or
  Dropbox: tests use mocks and fixtures, and `npm run build` is offline.
- Workers AI is the only AI path, and it runs inside the Worker.
- Connectivity is verified from the deployed Worker (`/api/health`), never
  inferred from a local `curl`.

## 10. Retries, recovery, deletion

- Job states: `queued → running → succeeded | failed → dead`. `claimJob` takes a
  120 s lease via a guarded UPDATE; concurrent consumers cannot double-process.
- `failJob` backs off 30 s (60 s for partial pipeline failures) and moves the job
  to `dead` at `max_attempts` (default 5).
- Draft-level bound: a failed draft retries at most 3 draft attempts
  (`DRAFT_MAX_ATTEMPTS`); beyond that it stays `failed` until the owner
  acts. The ordering gate (§5 in ARCHITECTURE) never burns a job attempt.
- Cron every 15 minutes re-enqueues up to 20 stale `queued|failed` jobs (lease
  expired > 10 min) and retries up to 10 tracks stuck in `deleting`. Dead
  jobs are not re-enqueued by the cron.
- Manual retry: the **Retry** button in `/queue` (failed drafts only)
  resets the draft to `received` and enqueues a fresh import job.
- Deletion: the **Delete** button in `/library`, confirmed inline. Status
  becomes `deleting` first (manifest drops it immediately), then cleanup removes
  the Dropbox audio and cover objects. A failed cleanup leaves the track in
  `deleting` for the cron to retry.

```bash
npx wrangler d1 execute sonora-cloud --remote \
  --command "SELECT id,type,attempts,last_error FROM jobs WHERE status='dead'"
npx wrangler d1 execute sonora-cloud --remote \
  --command "SELECT id,status,error FROM tracks WHERE status IN ('deleting','failed')"
npx wrangler d1 execute sonora-cloud --remote \
  --command "SELECT code,category,stage,message,created_at FROM error_log ORDER BY created_at DESC LIMIT 20"
```

## 11. Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Webhook returns 401 | secret mismatch | re-register (§6); compare `TELEGRAM_WEBHOOK_SECRET` |
| Update accepted, no draft | non-private update, non-owner sender, replay, or queue send failed | check `telegram_updates.status`, `jobs` rows; non-private/non-owner cases are expected to create nothing |
| Draft stuck before `awaiting_review` | queue undelivered, or an earlier unfinished draft from the same owner is holding the ordering gate | wait for the cron / gate retry; check `/queue` and `/errors` |
| `file_too_large` | > 20 MB Bot API cap | expected; not raised by Cloudflare; no other upload path exists |
| Draft cannot be approved (missing duration) | duration unknown (`NULL`) | expected publish block; retry or discard — duration is not editable |
| `dropbox_unavailable` in `error_log` / media 503 | no enabled account, quota, or disconnected account | connect/verify in `/dropbox`; check quota |
| `ai_metadata_failed` in `error_log` | Workers AI unavailable or invalid output | import continues with deterministic values; check `workers_ai` in `/status`; verify the model id |
| `workers_ai.ok === false` | model id invalid or unavailable | verify the model id in the catalog |
| `Owner configured: no` in `/status` | `TELEGRAM_OWNER_IDS` unset, empty, or malformed | fix the secret, redeploy |
| Dropbox Connect fails / callback 503 | `PUBLIC_WORKER_URL` still a placeholder or invalid | complete the two-step flow in §5, redeploy |
| OAuth state expired / unknown state | link older than 10 minutes, or replayed | start again from `/dropbox` for a fresh link |
| Callback: no refresh token returned | Dropbox app not requesting offline access | re-authorize from a fresh `/dropbox` link; check the app settings |
| Preview link answers 404 | expired (> 1 h), tampered, wrong owner, or published/discarded draft | expected generic 404; approve/edit/discard still work from the review message — an expired link is not reissued by any command |
| Track stuck `deleting` | provider delete failed | wait for the cron; check `/errors` |
| Import produces no preview message | Telegram send failed (best-effort) | check `/queue`: the draft state in D1 is authoritative, not the message |

## 12. Limits and plan dependencies

- Telegram Bot API download cap: 20 MB (hard provider limit). There is no
  other upload path.
- Signed draft preview links: 1 hour, HMAC-bound to the draft owner.
- No `ffmpeg`, no persistent filesystem: duration parsing covers MP3 (frame
  walk), FLAC (STREAMINFO), M4A (`mvhd`), OGG/Opus (last-page granule
  position), and WAV (data size / byte rate). Unparseable containers resolve
  to `duration: null`, so they block publishing unless Telegram reported
  a duration. Tag extraction covers ID3v2, FLAC Vorbis comments + pictures,
  M4A/MP4 atoms + `covr`, OGG Vorbis/Opus comments, and WAV LIST/INFO +
  embedded ID3. Cover art is accepted only as JPEG/PNG verified by magic
  bytes, at most 512 KiB and 4000 px on either side; anything else is dropped
  while the metadata is preserved.
- Queues: at-least-once, unordered; durable ordering is only per owner, at
  processing time (see ARCHITECTURE §5). Do not assume FIFO delivery.
- Workers AI, Queues, and D1 bill per usage with plan limits. Verify current
  entitlement in the dashboard; nothing here assumes a free tier.
- Storage is Dropbox-only: audio and covers live in the connected Dropbox
  accounts under `/SONORA/` (see `ARCHITECTURE.md` §2/§7). No other object
  storage is required or enabled for this project.

## 13. Credential rotation

1. `npx wrangler secret put <NAME>` with the new value, then redeploy so the
   new value is live.
2. `TOKEN_ENCRYPTION_KEY`: existing Dropbox ciphertext becomes unreadable.
   Disconnect and reconnect each Dropbox account to re-encrypt, then run Verify.
3. `TELEGRAM_WEBHOOK_SECRET`: re-register the webhook after rotating (the CI
   deploy does this), or all inbound updates return 401.
4. `TELEGRAM_OWNER_IDS`: rotation takes effect on redeploy (the allowlist is
   read at request time from the deployed environment).
5. `DROPBOX_APP_KEY` / `DROPBOX_APP_SECRET`: reconnect each Dropbox account
   after rotating the app credentials.
6. Revoke any leaked token at the provider, then rotate here. Never commit
   `.dev.vars` or paste secrets into issues. There is no password or session
   to rotate: the refactor removed all session-based access, so there is no
   password-reset path and no bootstrap secret.

## 14. What changed in the December 2026 Telegram-only refactor

Removed in the December 2026 Telegram-only refactor: the web management UI
and its session-based API, channel/group ingestion, browser upload, the
speech-to-text and lyrics features, and the configuration variables that
served them. Management is now Telegram-only (§6); the only AI step is
Workers AI metadata cleanup (§8).

The removal was non-destructive by design. Migrations 0001–0004 were left
untouched, and migration 0005 only adds tables and columns. The following
are retained unused — present in the schema, read or written by no current
code path, and not to be described as deleted: the `sources`, `admins`,
`sessions`, `lyrics`, and `audit_log` tables; the `drafts.lyrics` column;
the `oauth_states.admin_id` column; and the legacy `drafts.source` value
admitted by the CHECK for old rows. A code rollback therefore does not
need a schema rollback, and rolling back does not lose D1 data. Do not
drop these tables or columns in a cleanup without an explicit migration
and a backup, and do not build new features on them.

## 15. Desktop application (Tauri 2, native Arch Linux package)

Status: the shell is complete on branch `feature/native-arch-package`
(version `0.1.1`): `src-tauri/` config, RGBA icon set, empty plugin
capabilities, staging script, and a Linux-only CI workflow
(`.github/workflows/arch-linux.yml`) that builds the Tauri `pacman`
bundle in a real Arch Linux container, runs `makepkg` to produce a
native `.pkg.tar.zst`, installs and smoke-tests it, and publishes a
GitHub Release from `v*` tags. The workflow file cannot be pushed
through the GitHub API (403 on workflow paths); it must be applied
through the GitHub web UI before CI can run. The RGBA icons cannot be
pushed through the API either (binary files); they are uploaded
through the web UI from the verified local copies.
**No artifact is claimed until a CI run is green and the package has
been validated (metadata, file list, linkage, install/remove
cycle).** The first build is the CI run, not a local build.

### 15.1 What it is

Tauri 2 is a native shell around the system WebView. On Linux that is
WebKitGTK — the desktop app is not a fully native widget UI and does
not eliminate system runtime dependencies. The frontend is the same
static player; `scripts/stage-desktop.mjs` copies only the maintained
player files (`index.html`, `css/`, `js/`, `icons/`,
`manifest.webmanifest`, `sw.js` — 15 files) into generated
`desktop/dist/`, which `src-tauri/tauri.conf.json` packages as
`frontendDist`. No backend secrets are embedded. `index.html` sets
`window.SONORA_API` to the production Worker origin, so the desktop
player uses the same published catalog as the website. No plugins are
granted (`capabilities/default.json` has empty permissions): local
files use the browser file input and object URLs, exactly as on the
web. The service worker cannot register from the `tauri://` custom
scheme; registration is guarded and failure-tolerant, so this is a
no-op in the desktop app rather than an error.

The native package uses the host system for everything it can: the
installed binary links against the host GTK 3, WebKitGTK 4.1, GLib
and GStreamer libraries, and GStreamer discovers the host plugin
modules in `/usr/lib/gstreamer-1.0`. The package bundles no GTK,
WebKitGTK, or GStreamer runtime libraries. The single exception is
Tauri's own `asset://` media plugin (`libgsttauriasset.so`, shipped by
Tauri 2.13 in the bundle at `/usr/lib/SONORA/gstreamer-1.0/`), which
the Tauri runtime loads in addition to the system plugin path so
WebKitGTK can play `asset://` media. It is one plugin module, not a
duplicate GStreamer runtime.

### 15.2 Online catalog: CORS decision made and deployed

On Linux the Tauri webview origin is `tauri://localhost`, an opaque
origin. The Worker answers opaque-origin (`Origin: null`) requests on
the public read endpoints only — `/api/manifest.json` and
`/api/media/*` — with `Access-Control-Allow-Origin: null`, no
credentials, and read-only methods; the literal `tauri://localhost`
origin is allowlisted in `ALLOWED_ORIGINS` for engines that send it.
This was merged to the upstream repository (PR #15, merge commit
`5e35653`) and deployed (Worker version `7cb54f04`); the `Origin:
null` preflight was verified live (HTTP 204 +
`Access-Control-Allow-Origin: null`; an unlisted origin gets no CORS
headers). The webhook, signed-preview, health, and OAuth routes never
get null-origin headers.

What is still unverified: the real `Origin` header sent by the desktop
build has never been observed, and the catalog has not yet been seen
loading inside the desktop app on Arch. Do not claim the online
catalog works in the desktop app until it has been verified in a real
build on the target machine. Local-file playback and the full EQ/DSP
engine are unaffected — they never touch the network.

Why the earlier AppImage failed: it bundled core GStreamer libraries
without the plugin modules and rewrote the plugin search path, so
WebKitGTK's media backend could not find elements (`appsrc`,
`autoaudiosink`, `giostreamsrc`, `decodebin`) and logged GLib/GStreamer
criticals in its subprocesses. The native package does not rewrite any
plugin path and does not bundle the runtime, so the host plugins
resolve normally. No AppImage-specific workaround is maintained.

### 15.3 Prerequisites (build machine)

- Rust toolchain (stable, version 1.92 or newer — the minimum for
  Tauri CLI 2.13) and the Tauri CLI pinned to the first release whose
  pinned tauri-bundler (2.11.0) ships the `pacman` target:
  `cargo install tauri-cli --version "=2.13.0"`.
  `src-tauri/Cargo.toml` pins the crates exactly (`tauri` to `=2.13.0`,
  `tauri-build` to `=2.8.0`) for the same reason; there is no
  `Cargo.lock` in the repository, so the pins keep the CI build
  deterministic. The CLI version number is not the framework crate
  version: `tauri-build` has no 2.13.0 release (2.8.0 is the latest
  2.x, and the version `tauri` 2.13.0 itself requires via `^2.8.0`),
  so the two crates pin to different versions.
- Node.js (for the staging script and frontend tests only; no
  frontend bundler).
- Arch Linux system packages for Tauri 2 / WebKitGTK 4.1 (Arch does
  not split `-dev` packages; the runtime packages ship the headers):
  `base-devel`, `rust`, `nodejs`, `webkit2gtk-4.1`, `gtk3`,
  `gstreamer`, `gst-plugins-base`, `gst-plugins-good`,
  `gst-plugins-bad`, `gst-libav`, `librsvg`, plus
  `xorg-server-xvfb` and `desktop-file-utils` for the CI smoke test
  and desktop-entry validation. CI installs exactly this set in an
  `archlinux/archlinux` container.
- `makepkg` (from `base-devel`) runs as a non-root user; CI creates a
  `builder` user for it. Never run `makepkg` as root.

### 15.4 Build, CI, and release

Local build on Arch (after checking out the branch):

```bash
node --test tests/*.test.js
node scripts/stage-desktop.mjs
cd src-tauri
cargo tauri build   # pacman target only, per tauri.conf.json
# -> src-tauri/target/release/bundle/pacman/SONORA_0.1.1_x86_64.tar.gz
# (data/ tree only; sibling PKGBUILD + .SRCINFO in the same dir; NOT a ready package)
```

```bash
mkdir -p /tmp/sonora-pkgbuild
cp src-tauri/target/release/bundle/pacman/SONORA_0.1.1_x86_64.tar.gz src-tauri/target/release/bundle/pacman/PKGBUILD src-tauri/target/release/bundle/pacman/.SRCINFO /tmp/sonora-pkgbuild/
cd /tmp/sonora-pkgbuild
makepkg --noconfirm   # as a non-root user; never run makepkg as root (it extracts the archive itself)
# -> sonora-bin-0.1.1-1-x86_64.pkg.tar.zst
sudo pacman -U ./sonora-bin-0.1.1-1-x86_64.pkg.tar.zst
```

CI (`.github/workflows/arch-linux.yml`, Linux only): the `build` job
runs on pushes/PRs to `feature/native-arch-package` and `main`, on
`v*` tags, and on manual dispatch. It runs the frontend tests on the
runner, then a real Arch Linux container (Docker on the Ubuntu runner)
that installs the §15.3 packages, installs the pinned Tauri CLI,
stages the player, builds the `pacman` bundle, runs `makepkg` as the
`builder` user, and validates the result: `pacman -Qip` metadata and
dependency list, full file list, `ldd` with no missing libraries,
exactly one bundled `.so` (the Tauri `asset://` plugin), desktop entry
+ icons present, `desktop-file-validate` clean, required GStreamer
elements discoverable (`appsrc`, `autoaudiosink`, `giostreamsrc`,
`decodebin`, `faad`, `avdec_mp3`, `flacdec`, `wavparse`, `pulsesink`),
a real install under Xvfb with a launch smoke test, and a clean
`pacman -Rns` removal. The job uploads the `.pkg.tar.zst`, its SHA256
sidecar, and the PKGBUILD archive as artifacts. The `release` job runs
only on `v*` tags: it downloads those artifacts and attaches them to
the release for the tag (creating the release if the web UI did not).
No production secrets are used anywhere in the file. To release:
apply the workflow file, wait for a green `build` run on the branch,
merge into `main`, then create tag `v0.1.1` from the merge commit.

Record for every release: the CI run URL, the produced package name
and byte size, its SHA256, the `pacman -Qip` output, and the result of
launching it on the target system (window opens, local file picker
works, DSP controls respond in WebKitGTK, the remote catalog loads and
plays, seek works). Only then is the release announced.
Do not use a remote website URL as the production frontend: the app
must bundle its local assets.

### 15.5 Runtime dependencies (declared in the package)

`src-tauri/tauri.conf.json` (`bundle.linux.pacman.depends`) declares exactly:
`glib2`, `gstreamer`, `gst-libav`, `gst-plugins-bad`,
`gst-plugins-base`, `gst-plugins-good`, `gtk3`, `webkit2gtk-4.1`.
The bundler writes these verbatim into the generated PKGBUILD's
`depends` array (and `.SRCINFO`); no post-processing of the generated
PKGBUILD is applied. A top-level `bundle.pacman` key is invalid — the
config parser rejects it — so the settings must stay under
`bundle.linux.pacman`.
Rationale: `gtk3` + `webkit2gtk-4.1` are the WebKitGTK shell;
`gstreamer` + `gst-plugins-base` provide `decodebin` and the core
audio elements; `gst-plugins-good` provides FLAC/WAV demuxing and
PulseAudio output; `gst-plugins-bad` provides AAC (`faad`) decoding;
`gst-libav` provides FFmpeg-based MP3/AAC decoding. WebKitGTK declares
the plugin packages only as optional dependencies, so the SONORA
package promotes them to required — without them, remote tracks in
those formats cannot decode. The package name is `sonora-bin` (`-bin`
suffix: a prebuilt binary package; it provides and conflicts with
`sonora` by the bundler's default). Debian/Ubuntu (`.deb`) and
AppImage targets are intentionally not built on this branch: the
`.deb`/AppImage line stays on `desktop/tauri-linux` at `v0.1.0`.
Windows/macOS targets are intentionally not built.

## 16. PWA deployment notes

The PWA files (`manifest.webmanifest`, `sw.js`, `icons/`) deploy with
the existing GitHub Pages setup. Only `static.yml` deploys
automatically on pushes to `main`; `jekyll-gh-pages.yml` is
manual-only (`workflow_dispatch`), so two independent
`deploy-pages` jobs cannot race on the same `pages` concurrency
group. Verify after deployment: the manifest loads at
`https://<user>.github.io/sonora/manifest.webmanifest`, the service
worker registers with scope `/sonora/`, and the app shell loads
offline. The service worker never caches media or API responses beyond
the manifest fallback, so catalog/media behaviour is unchanged when it
is active.

## 17. End-to-end verification checklist (owner's step)

No live deploy, Dropbox, Telegram, or playback verification was done
from this environment for the Telegram-only refactor. The owner runs
these steps from their own machine and records the result of each. Do
not describe the end-to-end flow as verified until all 15 pass.

1. **Verify config.** The six secrets in §4 are set and `PUBLIC_WORKER_URL`
   is the real deployed origin; `ALLOWED_ORIGINS` lists the player origin.
2. **Bot and webhook.** Deploy (CI, §5) registers the webhook; `GET
   /api/health` shows `telegram.ok === true` and `webhook_url` equal to
   `<PUBLIC_WORKER_URL>/api/telegram/webhook`.
3. **Allowlist.** `/status` in the owner DM shows `Owner configured: yes`;
   a message from a non-owner account gets only the generic refusal and
   creates nothing.
4. **Dropbox connect.** In the owner DM, `/dropbox` → **Connect Dropbox** →
   authorize in the browser → callback answers "Dropbox connected" and
   the owner is notified in Telegram.
5. **Verify connection.** `/dropbox` shows the account as `Healthy` with
   quota populated (run **Verify** if it shows `Not verified`).
6. **Send real audio.** In the owner DM, send a real audio file under
   20 MB. Expect a receipt reply.
7. **Accept.** A draft is created for the message (no duplicate on
   redelivery); the owner sees it in `/queue`.
8. **Job processed.** The draft reaches `awaiting_review` and the owner
   receives exactly one preview message with per-field provenance.
9. **AI cleanup.** Provenance labels are accurate: `ai-suggested` only
   where the AI actually changed or suggested a value; no invented year;
   Persian text preserved. (Check `/errors` for `ai_metadata_failed` —
   its presence means deterministic values were kept, not that the
   import failed.)
10. **Dropbox object.** The audio object exists at its ID-derived path
    under `/SONORA/audio/`, and the cover (if the file had embedded
    artwork) under `/SONORA/covers/`.
11. **D1 references.** The track row carries the Dropbox path and account
    id, the `track_storage` audio row is `stored`, and the draft metadata
    matches the preview.
12. **Approve.** Pressing **Approve** in the preview flips the track to
    `ready` and the preview message is updated to Published.
13. **Manifest.** `GET /api/manifest.json` contains the track (and only
    `ready`, non-deleted tracks) with working `file`/`cover` URLs.
14. **Website.** The player, pointed at the Worker via `SONORA_API`,
    loads the catalog and shows the new track.
15. **Playback and seek.** Play the track in the browser, seek to a later
    position (Range request answers `206`), and confirm the cover art
    displays. Only then is the flow end-to-end verified.
