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
| `ALLOWED_ORIGINS` | `https://mhdlabs.github.io,https://mr-a01.github.io,tauri://localhost` | Comma-separated exact origins allowed CORS headers on public GET routes. The value in `wrangler.jsonc` is the truth; this table previously listed only the first origin. |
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

## 15. Desktop application (Tauri 2, Windows, Android, and Linux packages)

Status: the shell is complete on branch `release/desktop-distribution`
(version `0.1.1`): `src-tauri/` config, RGBA icon set, empty plugin
capabilities, staging script, a shared library entry point for
mobile (`src-tauri/src/lib.rs`), and CI workflows that build a
Windows portable EXE, four Android APKs, a native Arch package, a
DEB, and an AppImage, each with a SHA256 sidecar. The workflow files
cannot be pushed through the GitHub API (403 on workflow paths);
they must be applied through the GitHub web UI before CI can run.
The RGBA icons cannot be pushed through the API either (binary
files); they are uploaded through the web UI from the verified
local copies. The bundler derives platform icons (including the
Windows `.ico`) from the existing RGBA PNGs, so no icon file is
invented or committed for any platform.
**No artifact is claimed until a CI run is green and the artifact
has passed its own validation (metadata, ABI or control-file
checks, install/remove cycle where applicable).** The first build
is the CI run, not a local build. Filenames in this section that
CI has not yet observed are marked provisional; the CI jobs rename
or assert them, and this section is corrected after the first
green runs if the bundler names anything differently.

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

What is still unverified: the real `Origin` header sent by the
desktop build has never been observed, and the catalog has not yet
been seen loading inside the desktop app on Arch. Do not claim the
online catalog works in the desktop app until it has been verified
in a real build on the target machine. The Android origin above is
established from framework and configuration evidence, but live
confirmation inside a real Android build (catalog loads, a track
plays) is still the owner's retest. Local-file playback and the
full EQ/DSP engine are unaffected, since they never touch the
network.

Origin-observation checklist (owner step, one per platform; no
Worker code changes are authorized for this; observation only,
recorded here so a later CORS decision, if one is ever needed, is
based on observed values):

1. Run the real built app for the platform (Arch package, DEB,
   AppImage, Windows EXE, Android APK) on its target machine.
2. Open the player and watch the request the app sends to
   `GET /api/manifest.json` (device logs, proxy, or the Worker
   `wrangler tail` output). Record the exact `Origin` header value
   sent, or record that no `Origin` header was sent.
3. Record whether the catalog loaded, and whether a track played
   with seeking. If the catalog did not load, record the exact
   response status and whether CORS headers were present.
4. The Windows (WebView2/Chromium) origin is UNKNOWN and must not
   be assumed to equal `tauri://localhost` or `null`. The Android
   origin is established from Tauri framework evidence as
   `http://tauri.localhost` (see the paragraph above), but the
   exact header from a real Android build has still not been
   observed in a request: record it on the retest. Until each
   platform's catalog loading is confirmed inside a real build,
   that platform's online catalog stays unverified, even if
   another platform already works.

Why the earlier AppImage failed: it bundled core GStreamer libraries
without the plugin modules and rewrote the plugin search path, so
WebKitGTK's media backend could not find elements (`appsrc`,
`autoaudiosink`, `giostreamsrc`, `decodebin`) and logged GLib/GStreamer
criticals in its subprocesses. The native package does not rewrite any
plugin path and does not bundle the runtime, so the host plugins
resolve normally. The AppImage target is now built again, with
`bundleMediaFramework: false` and a CI regression check that fails
the job if any GStreamer runtime library is bundled (see §15.5).
The DEB target likewise declares the host runtime as package
dependencies instead of bundling it.

Android origin, established from framework evidence: Tauri v2
serves the app from `http://tauri.localhost` on Android and
Windows (system WebViews cannot serve custom schemes), so the
Android app sends `Origin: http://tauri.localhost`, which was not
in `ALLOWED_ORIGINS` and the manifest fetch was CORS-blocked,
leaving the library empty while the website worked. Both
`http://tauri.localhost` and the opt-in `https://tauri.localhost`
variant are now allowlisted in `cloud/worker/wrangler.jsonc`
alongside `tauri://localhost`; the allowlist check stays an exact
match and no other origin gains access. This is code and framework
evidence, not a live observation: the exact `Origin` header from a
real Android build has still not been observed in a request, and
catalog loading inside the Android app is confirmed only by the
owner's retest. IMPORTANT: the Worker reads `ALLOWED_ORIGINS`
from its deployed configuration, so the Android fix takes effect
only after a production redeploy from the upstream main branch
(see §5); deploying the fork or merging the branch alone does
not change the live Worker.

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
  frontend bundler). Desktop CI uses Node 22; the Cloudflare
  workflow uses Node 24; both run the frontend suites. Local
  Worker work still needs Node 22.5 or newer (`node:sqlite` in
  the Worker tests), so Node 22 in a desktop workflow is not a
  claim that Node 20 or plain Node 22 runs the Worker tests.
- Windows build machine: Visual Studio Build Tools (MSVC + Windows
  SDK) and the WebView2 runtime for testing; the CI job runs on
  `windows-2022` and uses the preinstalled Rust toolchain.
- Android build machine: JDK 17, the Android SDK command-line
  tools, platform `android-34`, build-tools `34.0.0`, NDK
  `27.0.12077973`, and the four Rust Android targets (CI installs
  exactly this set; see `.github/workflows/android.yml`). The
  Android SDK versions are pinned inputs to that workflow and are
  confirmed or corrected from its first run log, not from memory.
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

Targets semantics (read before changing any workflow): the config
`bundle.targets` is the union `["pacman", "deb", "appimage", "app"]`.
No CI job relies on the union: every job passes an explicit
`--bundles` selection, so each job produces only its own format and
the pacman job's output is identical to the pacman-only era. The
union exists so a local `cargo tauri build` without flags still
offers every configured format on the platform it runs on (the
bundler silently skips formats that do not apply to the host OS).
Do not add `nsis`, `msi`, `rpm`, `dmg`, or `updater` to the union
without a matching decision in this section: those formats are
deliberately not shipped in this milestone.

CI jobs and their `--bundles` selections:

| Workflow | Runner | Selection | Artifacts (each + `.sha256`) |
|---|---|---|---|
| `arch-linux.yml` | Arch container on `ubuntu-22.04` | `--bundles pacman` | `SONORA-linux-pacman`: `.pkg.tar.zst`, the bundler `.tar.gz`, `PKGBUILD`, `.SRCINFO` |
| `linux-deb-appimage.yml` | `ubuntu-22.04` | `--bundles deb,appimage` | `SONORA-linux-deb`: `.deb`; `SONORA-linux-appimage`: `.AppImage` |
| `windows.yml` | `windows-2022` | `--bundles app` | `SONORA-windows-x64-portable`: renamed portable `.exe` (see §15.6) |
| `android.yml` | `ubuntu-22.04` | Android builds (no desktop bundles) | `SONORA-android-universal`, `SONORA-android-arm64`, `SONORA-android-armv7`, `SONORA-android-x86_64` (see §15.7) |
| `cargo-lock.yml` | `ubuntu-22.04`, dispatch only | none (lockfile generation) | no artifacts; commits `src-tauri/Cargo.lock` (see §15.8) |

All five workflows trigger on pushes to `release/desktop-distribution`
and `main`, on `v*` tags, and on PRs to `main`, plus manual dispatch,
except `cargo-lock.yml`, which is dispatch-only. All use
`contents: read` by default, pinned action SHAs, and
`if-no-files-found: error` on every upload. No workflow in this
section uses a pages concurrency group, and none deploys the Worker
(the deploy gate in `cloudflare-production.yml` is untouched).

CI (`arch-linux.yml`, Linux only): the `build` job runs the frontend
tests on the runner, then a real Arch Linux container (Docker on the
Ubuntu runner) that installs the §15.3 packages, installs the pinned
Tauri CLI, stages the player, builds the `pacman` bundle, runs
`makepkg` as the `builder` user, and validates the result:
`pacman -Qip` metadata and dependency list, full file list, `ldd`
with no missing libraries, exactly one bundled `.so` (the Tauri
`asset://` plugin), desktop entry + icons present,
`desktop-file-validate` clean, required GStreamer elements
discoverable (`appsrc`, `autoaudiosink`, `giostreamsrc`, `decodebin`,
`faad`, `avdec_mp3`, `flacdec`, `wavparse`, `pulsesink`), a real
install under Xvfb with a launch smoke test, and a clean
`pacman -Rns` removal. The builder script copies the `.pkg.tar.zst`,
the bundler `.tar.gz`, and the sibling `PKGBUILD` + `.SRCINFO` into
`dist/`, and the job asserts all four are present before uploading:
the bundler never puts the PKGBUILD inside the archive, so without
that copy the claimed PKGBUILD artifact was never uploaded. The
`release` job runs only on `v*` tags: it downloads those artifacts,
derives the package filename from the actual `.pkg.tar.zst` in the
artifact set (never a hardcoded filename), and attaches them to the
release for the tag (creating the release if the web UI did not).
No production secrets are used anywhere in the file. To release:
apply the workflow files, wait for green `build` runs on the
branch, merge into `main`, then create tag `v0.1.1` from the merge
commit.

Release assembly and checksums: every distributable file ships
with a SHA256 sidecar written by the job that produced it
(`<file>.sha256`, `sha256sum` format). A release is assembled only
from green CI artifacts for the tagged commit; the release notes
name each file as built (the pacman notes derive the package
filename at release time). Verify a download with
`sha256sum -c <file>.sha256` (Linux) or the hash published
alongside the asset before running it. No checksum is ever typed
by hand into docs: if a checksum appears in a release note, it was
copied from the CI sidecar output.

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
`sonora` by the bundler's default).

The DEB package (`bundle.linux.deb`) declares the Ubuntu 22.04
runtime names for the same stack: `libwebkit2gtk-4.1-0`,
`libgtk-3-0`, `libglib2.0-0`, `libgstreamer1.0-0`,
`gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`,
`gstreamer1.0-plugins-bad`, `gstreamer1.0-libav`. The CI job reads
the real generated control file and asserts the webkit, GTK, and
GStreamer entries; the exact control-file versions are whatever
the bundler wrote and are never restated here. The AppImage
declares no runtime dependencies in the bundle: with
`bundleMediaFramework: false` it uses the host GTK, WebKitGTK, and
GStreamer libraries and plugins. The shared GStreamer libraries stay out of the AppImage because the build step sets linuxdeploy's LINUXDEPLOY_EXCLUDED_LIBRARIES variable, since the flag alone does not stop linuxdeploy from deploying the libraries WebKitGTK links. FUSE (`libfuse2`) is a host
requirement for running an AppImage directly (it is not bundled;
CI smoke-tests the extracted AppRun so the runner does not need
FUSE). RPM, macOS, and iOS targets are intentionally not built in
this milestone.

### 15.6 Windows portable EXE

Deliverable: the genuine Tauri release executable
(`src-tauri/target/release/sonora.exe`, x86_64), renamed in CI to
`SONORA-0.1.1-windows-x64-portable.exe` (provisional name until
the first green Windows run confirms the build output path), with
a SHA256 sidecar. No installer is shipped: there is no NSIS or
WiX configuration, and the user runs the EXE from any folder. The
EXE is unsigned, so Windows SmartScreen will warn on first run;
that is stated here rather than hidden, and no signing claim is
made.

WebView2 runtime requirement (honest statement): the EXE needs
the system Microsoft Edge WebView2 runtime. It is preinstalled on
Windows 11 and present on most updated Windows 10 systems. On a
machine without it, the app cannot render: install the Evergreen
WebView2 Runtime from Microsoft, then relaunch. The config value
`bundle.windows.webviewInstallMode` (`downloadBootstrapper`,
silent) applies only to installer builds; no installer runs for
the portable EXE, so it downloads nothing. A fixed-version
runtime bundle (about 180 MB of Chromium) was considered and
rejected as disproportionate for this app; if offline machines
without WebView2 become a real requirement, that decision is
revisited with its size cost stated, not silently.

Owner verification checklist (unverified until each item is
recorded with its result):

1. Download the EXE and its `.sha256` sidecar; verify the hash.
2. Run it on Windows 11: the window opens, a local file plays,
   DSP controls respond, the remote catalog loads and plays, seek
   works. Record the observed `Origin` per §15.2.
3. Repeat step 2 on a Windows 10 machine with WebView2 present,
   and, if available, on a machine without WebView2: record the
   exact failure or prompt shown, and that installing the
   Evergreen runtime fixes it.

### 15.7 Android APKs

Deliverables: exactly four APKs, all version `0.1.1`,
applicationId `com.mhdlabs.sonora`:

| Artifact | ABI inside | Intended device class |
|---|---|---|
| `SONORA-android-universal` | `arm64-v8a`, `armeabi-v7a`, `x86_64` | any supported device (largest file) |
| `SONORA-android-arm64` | `arm64-v8a` only | modern 64-bit ARM phones |
| `SONORA-android-armv7` | `armeabi-v7a` only | 32-bit ARM devices, including the likely Galaxy S6 variant (see below) |
| `SONORA-android-x86_64` | `x86_64` only | 64-bit x86 emulators and devices |

No 32-bit x86 (`x86`/i686) APK is built or shipped; the CI job
fails if any `lib/x86/` entry appears in any APK.

How they are produced: `.github/workflows/android.yml` installs
JDK 17, the Android SDK (platform `android-34`, build-tools
`34.0.0`, NDK `27.0.12077973`), the Rust Android targets, and the
pinned Tauri CLI. When `src-tauri/gen/android` is absent it runs
`cargo tauri android init` (never hand-written Gradle or manifest
files), prints the generated metadata lines to the run log, and
commits the generated files back with `[skip ci]` so later runs
build from the committed scaffolding. It then runs two
`cargo tauri android build --apk` passes over
`--target aarch64 --target armv7 --target x86_64`: one universal
pass and one `--split-per-abi` pass. The generated
`versionCode`, `minSdk`, `targetSdk`, and `compileSdk` values are
whatever the generator wrote; they are recorded from the first
green run log and from `aapt2 dump badging` output, and are not
asserted here until then. The job asserts, from the real APKs:
applicationId `com.mhdlabs.sonora`, versionName `0.1.1`, the ABI
contents in the table above, and no `lib/x86/` entry.

Mobile entry point: Android and iOS have no `main()`. The Tauri
builder therefore also lives in `src-tauri/src/lib.rs` behind
`#[cfg_attr(mobile, tauri::mobile_entry_point)]`, with
`[lib] crate-type = ["staticlib", "cdylib", "rlib"]` in
`src-tauri/Cargo.toml` (template convention, lib name `app_lib`).
`src-tauri/src/main.rs` is the desktop binary entry point and is
unchanged. The Android job fails fast if `lib.rs` or the
`crate-type` line is missing. The first green Android run
confirms that the generated Gradle project binds to the `app_lib`
library name; if it does not, the run log says so and the fix
belongs in the generated scaffolding, not in a guessed file.

Signing: release APKs are signed in CI with `apksigner`
(v1+v2+v3) only when the owner has provisioned all four secrets
(`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). The keystore is
decoded in the runner only, used once, and deleted in the same
step; no key material is committed or logged. That real-signing
path is unchanged by test signing.

Test signing (temporary, for testing only): when any secret is
absent, the job generates an ephemeral debug keystore inside the
run (`keytool`, random password, deleted in the same step, never
stored, never reused across runs) and signs all four APKs with
`apksigner` (v1+v2+v3), printing `apksigner verify --print-certs`
output including the certificate SHA-256 fingerprint so the
tester can confirm identity. The staged APKs keep their canonical
filenames and each artifact carries a `TEST-SIGNED.txt` marker
stating the key is random per run. A test-signed APK is NOT a
release signature and must never be described as signed or
release-ready. Before installing a build signed with the real
release key, uninstall the test-signed app: Android requires
identical signatures for updates. The owner provisions the
keystore (a new upload key, kept outside the repo); rotating it
later requires re-signing, and already installed APKs signed
with the old key cannot be updated in place by APKs signed with
a new key.

Galaxy S6 statement (verified vs assumed, kept separate): the
Galaxy S6 (Exynos 7420) is 64-bit hardware, but Samsung shipped
32-bit Android on the S6. The `armeabi-v7a` APK is therefore the
LIKELY S6 variant; whether the 64-bit APK runs on a given S6 is
UNVERIFIED and must not be claimed. Physical-device testing on
the S6 remains the owner's step: install the `armeabi-v7a` APK,
record whether it installs and launches, whether the catalog
loads (record the observed origin per §15.2), and whether local
and remote playback and seeking work.

Android startup and independence fixes (December 2026, on the
distribution branch): the player renders without waiting for the
online catalog, the manifest fetch is bounded (12 s timeout, one
retry, Retry button on failure), and the "Your files & imports"
section, local playback, and direct online import work even when
the catalog is empty or failed. See §15.10 for the behavior, the
limits, and the observation marks.

### 15.8 Cargo.lock and build determinism

There is no `Cargo.lock` in the repository until real cargo
generates one. The exact pins in `src-tauri/Cargo.toml`
(`tauri =2.13.0`, `tauri-build =2.8.0`) are the determinism
mechanism until then; do not loosen them. The lockfile lands
through a guarded `cargo-lock` job in
`.github/workflows/arch-linux.yml`: on pushes to
`release/desktop-distribution` or `main` it installs Rust, runs
`cargo generate-lockfile`, and commits ONLY `src-tauri/Cargo.lock`
back with `[skip ci]` when the lockfile is absent or stale; when
it is current, the job exits without committing. It never runs on
pull requests or tags, so it cannot loop. The standalone
dispatch-only workflow `.github/workflows/cargo-lock.yml` stays
in the tree for manual use after merge to `main`: GitHub does
not list or dispatch workflows that exist only on a non-default
branch, so the dispatch-only file alone cannot land the lockfile
from this branch. After the lockfile lands, every Rust
CI job verifies it with `cargo generate-lockfile --locked`
(which fails if `Cargo.toml` and the lockfile disagree) before
building; before it lands, the same jobs print that no lockfile
exists yet instead of failing. A lockfile produced any other way
(by hand, by copying, or by a different manifest) is not
accepted: regenerate it with the workflow and say so.

### 15.9 Performance concern: high CPU usage (user-reported, unmeasured)

The user has reported high CPU usage. Status: USER-REPORTED and
UNMEASURED. No measurement, profile, or reproduction exists in
this repository, and no cause is claimed here: in particular, no
code path (rendering loop, timers, DSP graph, or anything else)
is named as the cause, because none has been measured. This item
is recorded as a roadmap/deferred investigation, not as a
diagnosed defect and not as fixed work:

1. Reproduce on a stated machine and build, with the exact
   conditions (idle player vs playing, catalog loaded or not,
   EQ/DSP on or off) recorded.
2. Measure with the platform profiler and record CPU per
   process/thread before changing anything.
3. Only then propose a fix, with before/after measurements.

Do not describe this concern as resolved, improved, or explained
until steps 1-3 are recorded. Do not add speculative
optimizations in its name.

### 15.10 Android startup, offline independence, and direct import

Real-device report (December 2026, ARM64 APK from the distribution
branch): a multi-minute black screen before the UI appeared, and an
empty online library while the website worked. Both root causes
were found in code, not assumed:

1. Startup: `index.html` loaded eight font stylesheets from a CDN
   as render-blocking links. Browsers block first paint and body
   script execution on pending stylesheets, and the intro overlay
   is dismissed only by script, so a slow or unreachable CDN left
   a black screen for minutes. The font links now load
   asynchronously (`media="print"` with an `onload` swap to
   `all`, plus a `noscript` fallback) and the fonts themselves
   are unchanged. The service worker was checked and is not a
   cause: it registers on window `load` and never caches API or
   media responses.
2. Empty library: the Android WebView origin
   `http://tauri.localhost` was missing from the Worker
   `ALLOWED_ORIGINS` (see §15.2). The fix is the allowlist
   change only; no `corsHeaders()` logic changed, and website
   behavior is unchanged.

Behavior after the fix:

- Boot order: local CSS and scripts load, the UI renders, then
  the manifest fetch runs asynchronously. The manifest fetch
  aborts after 12 seconds (`MANIFEST_TIMEOUT_MS` in `js/app.js`)
  and retries once after 1.5 seconds; after that the catalog
  shows an error state with a working Retry button. The player,
  local playback, and import never wait on the catalog.
- "Your files & imports" appears on the home page, the music
  page, and a Files & imports tab on the library page, in all
  cases regardless of catalog state. Local files use the system
  picker or drag and drop, play through the existing engine
  with EQ and visualizer, and are never uploaded or persisted.
- Import Online Music: paste a direct audio URL. Validation
  (`js/media-import.js`, unit-tested without a browser) accepts
  absolute `http://` and `https://` URLs only and rejects empty,
  overlong, non-URL, wrong-scheme, and hostless input with a
  specific message. A missing audio extension is a warning, not
  a rejection. A CORS probe (HEAD, 6 s timeout) decides the
  playback path: a CORS-clean URL plays through the Audio
  Studio graph; a URL whose server sends no CORS headers plays
  through a second, graph-less audio element so playback still
  works. If the graph path errors, the player retries once
  through the direct element. Imports are never uploaded, never
  added to the catalog, and never persisted.
- Limits, stated honestly: direct imports have no EQ, no
  visualizer (the visualizer draws synthetic motion instead of
  reading stale analyser data), and playback rate follows the
  EQ rate setting only as a best effort. Web page URLs are not
  playable; no server-side fetching of arbitrary URLs exists.
  Imported durations fill in from media metadata after load.
- Observation: `window.SONORA_BOOT` exposes `firstRenderMs`,
  `catalogMs`, and `catalogStatus` (ready, error, or loading),
  measured from script start. On a device, read
  `JSON.stringify(window.SONORA_BOOT)` in the WebView console.
  No device timing is claimed from CI or from this repository:
  cold-start measurement on a real device remains the owner's
  step, and the multi-minute black screen is confirmed fixed
  only by that retest.
- Tests: `tests/import-startup.test.js` covers URL validation,
  titles, extension warnings, non-blocking fonts, the bounded
  manifest fetch, section independence, the dual-element
  fallback, and the allowlist. The full frontend suite and the
  full Worker suite run in CI; the Worker dry-run build needs
  wrangler and does not run on machines without it.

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
