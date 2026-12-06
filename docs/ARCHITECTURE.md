# Architecture

Describes what the code in this repository actually does. Anything marked
*best-effort* is exactly that — it is not a guarantee.

## 1. Component map

| Component | Responsibility | Location |
|---|---|---|
| Player | Static catalog UI, playback, EQ, ID3 fallback | `index.html`, `js/`, `css/` |
| Worker | HTTP API, Telegram intake, queue consumer, cron, media delivery | `cloud/worker/src/index.js` |
| D1 | Authoritative catalog, jobs, drafts, storage records | `cloud/worker/migrations/*.sql` |
| Queues | At-least-once async import/cleanup delivery + DLQ | `wrangler.jsonc` |
| Dropbox | Only persistent file storage: audio and covers under `/SONORA/` | `src/services/dropbox.js`, `src/services/storage.js` |
| Workers AI (`AI`) | Metadata cleanup only (no other AI step) | `src/services/metadata.js`, `src/services/ai.js` |
| Telegram bot | The only management interface | `src/routes/telegram.js`, `src/services/menus.js` |
| GitHub Pages | Static player hosting | `.github/workflows/` |

```mermaid
flowchart LR
  TG[Telegram Bot API] -->|webhook update| W[Worker]
  W --> D1[(D1)]
  W -->|jobId, draftId| Q[[Queue: sonora-import]]
  Q --> WC[Queue consumer]
  WC --> TG
  WC --> DBX[(Dropbox)]
  WC --> AI[[Workers AI]]
  WC --> D1
  P[Static player] -->|GET /api/manifest.json| W
  P -->|GET /api/media/*| W
  O[Owner in Telegram DM] -->|menu / commands / audio| TG
```

## 2. Root website ↔ Worker

The player is build-free and production-only. `index.html` configures
`window.SONORA_API` to the deployed Cloudflare Worker. `loadManifest()`
in `js/app.js` performs one request to
`${SONORA_API}/api/manifest.json`:

- A successful response must contain a `tracks` array. Only entries
  with the required published-track fields are merged into the catalog.
- A successful empty array is a valid empty catalog.
- A network, HTTP, or schema failure is shown as a catalog-unavailable
  state. The client never reads a static manifest or substitutes demo data.
- The service worker does not intercept or cache the cross-origin Worker
  request. Its app-shell cache is versioned so older cached UI is invalidated.

`mergeManifestTrack()` derives stable slugs from the published
artist/album names. The manifest endpoint selects only
`status='ready' AND deleted_at IS NULL AND dropbox_path IS NOT NULL`,
ordered by `ready_at DESC, id DESC`, capped at 2000 rows. `file` and
`cover` are URLs to the Worker media endpoints
(`<PUBLIC_WORKER_URL>/api/media/<trackId>` and `.../cover`), never
storage URLs. Requests get CORS headers only when the `Origin` is in
`ALLOWED_ORIGINS`. Exception, scoped to the public read endpoints only:
the Tauri desktop webview (Linux/WebKitGTK) is an opaque origin, so its
requests arrive with `Origin: null`; `/api/manifest.json` and
`/api/media/*` answer those with `Access-Control-Allow-Origin: null`, no
credentials, and read-only methods. The literal `tauri://localhost`
origin is allowlisted in `ALLOWED_ORIGINS` for engines that send it.
The webhook, signed-preview, health, and OAuth routes never get
null-origin headers.

Audio and covers are served by `GET|HEAD /api/media/<trackId>` (audio) and
`/api/media/<trackId>/cover` from Dropbox, resolved through D1
(`track_storage`, with a fallback to the denormalized track columns), with
`accept-ranges: bytes`. Only `ready`, non-deleted tracks stream; anything else
is `404`. A disconnected or missing storage account answers `503`. Range
parsing supports `bytes=a-b`, `bytes=a-`, `bytes=-n`; unsatisfiable ranges
return `416` with `content-range: bytes */<size>`. Successful ranges return
`206`. The file is streamed from Dropbox without buffering and without
exposing any token or storage URL to the browser. A storage lookup failure
answers `502`.

## 3. Public route table

Every route is registered in `src/index.js`. There are no other HTTP routes:
unknown paths answer `404`, and the Worker declares no assets binding.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/telegram/webhook` | Telegram updates (secret header required). The only management entrypoint. |
| `GET` | `/api/manifest.json` | Public catalog (published tracks only). CORS per `ALLOWED_ORIGINS`. |
| `GET\|HEAD` | `/api/media/:id` | Published-track audio, streamed from Dropbox with Range support. |
| `GET\|HEAD` | `/api/media/:id/cover` | Published-track cover art. |
| `GET\|HEAD` | `/api/preview/:id` | Signed draft preview (audio), owner-only, 1-hour expiry. See §4.2. |
| `GET\|HEAD` | `/api/preview/:id/cover` | Signed draft preview (cover). |
| `GET` | `/api/health` | Deployed-worker diagnostics. See §11. |
| `GET` | `/api/dropbox/callback` | Dropbox OAuth callback only. Minimal plain-text response, no UI. See §10. |

`OPTIONS` requests are answered with `204` and the CORS headers for the
request origin when allowlisted (or, on the public read endpoints only,
for an opaque `null` origin). The webhook and OAuth callback do not get
CORS headers. All failures use the `{ "error": { "code", "message" } }`
shape, except the OAuth callback, which answers plain text.

> Removed in the December 2026 Telegram-only refactor: the web management
> UI and its session-based API, channel/group ingestion, browser upload,
> speech-to-text and lyrics features, and the obsolete configuration
> variables that served them. Legacy schema rows for those features are
> retained unused — see §6.

## 4. Telegram intake and management

`POST /api/telegram/webhook` in `src/routes/telegram.js` is the only
management surface:

1. Compare `x-telegram-bot-api-secret-token` to `TELEGRAM_WEBHOOK_SECRET`
   (length-checked, byte comparison). Mismatch → `401`.
2. Reject malformed JSON or a missing numeric `update_id` → `400`.
3. `INSERT OR IGNORE INTO telegram_updates` — `update_id` is the PK, so a
   replay returns `{ ok: true, duplicate: true }` and does no work.
4. Callback queries are handled first (see §4.3); everything else is
   routed by chat type. Only `chat.type === 'private'` messages reach the
   owner workflow. Non-private updates (groups, channels, edited messages)
   are recorded as `ignored`, answered with `200`, and get **no** Telegram
   reply and create nothing.
5. For a private message, the sender must be on the owner allowlist
   (`TELEGRAM_OWNER_IDS`, read at request time; unset/empty/malformed means
   nobody is an owner). Non-owners get one generic refusal and nothing is
   created; no draft or library detail ever leaks to them.
6. A Telegram send failure never fails the webhook: replies are
   best-effort and the update is still acknowledged.

`registerWebhook` is not a Worker route: the CI workflow registers the
webhook with `setWebhook`, `secret_token = TELEGRAM_WEBHOOK_SECRET`, and
`allowed_updates: ["message", "callback_query"]` (see OPERATIONS §6).

### 4.1 Owner drafts (private chats)

Audio sent to the bot in a private chat by an owner becomes a draft. Voice
messages are not drafts. `extractDmAudio()` accepts `audio`, or a `document`
with an audio MIME type (or `application/octet-stream`) or a known audio
extension (mp3/m4a/mp4/aac/ogg/oga/opus/flac/wav/wave).

1. A `drafts` row and a `tracks` row sharing one UUID are created
   (`tracks.status='pending'`, invisible to the manifest); the shared id lets
   the Dropbox pool (`track_storage`, FK to `tracks`) and the existing
   deletion cleanup work unchanged. `UNIQUE (telegram_chat_id,
   telegram_message_id)` on `drafts` prevents two drafts from one message,
   and a redelivered update that races creation is answered as a duplicate.
2. The durable per-owner sequence is assigned atomically **before** enqueue
   (`assignOwnerSequence`, see §5), so drafts from one owner are processed
   in arrival order.
3. A file larger than 20 MB (`TELEGRAM_DOWNLOAD_LIMIT_BYTES`, the Bot API
   download ceiling, enforced again on the downloaded bytes) is marked
   `failed` (`file_too_large`) and the owner is told honestly that Telegram
   cannot deliver it. Nothing is downloaded and nothing is enqueued.
   There is no minimum-duration rejection: short audio is accepted.
4. Otherwise a `jobs` row (`type='import'`, `track_id=NULL`, payload
   `{ draft_id, ext }`) is created and `IMPORT_QUEUE.send({ jobId, draftId })`
   is attempted. If the send fails, the job row survives and the cron
   re-enqueues it; the owner still gets a receipt reply.
5. `processDraft` (`src/jobs/draftImport.js`) runs: download → tags/duration
   probe → deterministic metadata → Workers AI metadata cleanup (see §9)
   → Dropbox upload → one preview message. The preview shows
   title/artist/album/year/genre, duration, file size, and cover presence,
   each metadata field with its provenance label, plus an inline keyboard
   (Approve / Edit metadata / Discard) and, when an absolute signed URL can
   be built, a **Preview audio** URL button. The draft moves to
   `awaiting_review` only after the preview message is sent.
6. Approve requires title, artist, and a known duration, then flips the
   track to `ready` (the only path by which a draft reaches the manifest).
   Discard claims the draft first, then deletes the Dropbox objects via
   `cleanupTrack`; if deletion fails, the draft returns to its previous
   state so the owner can retry. Editing is two-step (Edit metadata →
   field keyboard → reply with the value); replies are NFC-normalized and
   validated (title/artist/album 1–200 chars, year a 4-digit number
   1900–2100 or empty to clear, genre 1–80 chars, control characters
   rejected), marked `user-confirmed`, and the preview is re-rendered.
   `/cancel` clears a pending edit. Nothing auto-publishes, ever.

Draft state machine (`drafts.status`, guarded single-`UPDATE` transitions
in `src/db/drafts.js`; an unexpected-state transition is a no-op returning
the current row):

```text
received ──> downloading ──> processing ──> awaiting_review ──┬─> approved ──> publishing ──> published
                                                              └─> discarded
   \______________ failed (bounded retry: at most 3 draft attempts; explicit Retry only) ____________/
```

A redelivered queue job for a draft at `awaiting_review` or beyond is a
no-op. A `failed` draft retries only while `attempts < 3` (plus the
job-level bound in §5), then stays `failed` until the owner retries or
discards it from `/queue`.

### 4.2 Signed draft preview

`GET|HEAD /api/preview/{draftId}[/cover]?exp=&sig=` streams the stored draft
audio/cover with the same Range/HEAD behaviour as the public media route.
The signature is HMAC-SHA256 over `draftId:ownerId:exp`, keyed by
SHA-256 of `TELEGRAM_WEBHOOK_SECRET + ':preview'`, with the owner id taken
from D1 at verification time — never from the client. Links live at most
one hour (`PREVIEW_URL_TTL_SECONDS = 3600`). Every failure (missing draft,
bad/expired/tampered signature, wrong owner, published/discarded draft,
legacy browser-upload draft, no stored object) answers the same generic
`404`, so a forged link leaks nothing about which drafts exist. No session
is involved; the signature is the credential. Published tracks use the
public media route, never this one.

### 4.3 Telegram UI: menu, commands, callbacks

The main navigation is an **inline keyboard** (`mainMenuKeyboard()` in
`src/services/menus.js`) with seven buttons:

| Button | Opens |
|---|---|
| 🎵 Music Library | Library (published + drafts filter) |
| 📥 Add Music | Import instructions (formats, 20 MB limit) |
| ⏳ Import Queue | Drafts, ordered by `owner_sequence` |
| ☁️ Dropbox | Accounts, Connect / Verify / Disconnect |
| 📊 Status | Live health report |
| ⚙️ Settings | Real configuration state + wired actions |
| ❓ Help | Help text |

Navigation edits the existing bot message in place
(`editMessageText`/`editMessageReplyMarkup`); a new message is sent only
when editing is impossible. `/start` sends the welcome text, removes the
legacy reply keyboard exactly once (`remove_keyboard`), and then sends
the inline menu as its own message. `parseCommand` still maps the old
reply-keyboard labels (owners may have the old keyboard cached) and all
eight slash commands.

**Settings is real, not decorative.** The Settings view shows only true
live state from `healthReport` — owner allowlist configured (yes/no,
never the ids), per-account Dropbox health, the centralized AI model id,
queue binding presence, and Dropbox-only storage — plus only actions
that genuinely work: per-account Verify/Disconnect shortcuts, a Dropbox
shortcut, and Re-check (re-runs the health report). There are no toggles
and no Help redirect. The legacy `settings` table remains unused.

`parseCommand` normalizes owner text: a reply-keyboard label, or a leading
command with an optional argument. Commands always win over a pending edit
value. The commands are:

- `/start` — welcome text + menu. `/help` — help text + menu. The help text
  states the import rule (send audio, drafts wait for review, nothing
  publishes automatically, ~20 MB Telegram limit) and lists the commands.
- `/library` — published tracks, 5 per page, newest first, via SQL
  `COUNT` + `LIMIT`/`OFFSET` pagination (never the whole library in one
  message). Each row has a details button and a Delete button. A
  Published/Drafts filter lists `awaiting_review`/`processing`/failed
  drafts with Review/Retry/Discard actions. Details show title/artist/album/year/genre/duration/status
  plus per-field edit buttons (via `sonora:` callbacks) and a delete flow
  with an explicit Yes/No confirmation. Editing a published track stores a
  `pending_edits` row; the owner's next text reply is the new value
  (validated like a draft edit, year 1900–2100 or empty to clear — clearing
  a published track's year writes `NULL` via the same update path; a draft
  year edit with an empty value removes the field). `/cancel` clears it.
  Deleting marks the track `deleting` (manifest drops it immediately) and
  enqueues a `cleanup` job.
- `/library <text>` — search mode: first 10 matches on title/artist/album,
  newest first. Search mode is **not** paginated; say so, do not imply pages.
- `/queue` — the owner's drafts in `received`/`downloading`/`processing`/
  `awaiting_review`/`failed`, ordered by `owner_sequence`, 5 per page via
  SQL pagination. Rows show a friendly status label plus the sanitized,
  truncated failure reason for failed drafts. Buttons: Review (awaiting
  review), Retry (failed), Discard (awaiting review or failed).
- `/dropbox` — account list with display status and quota, a Connect
  button (fresh single-use OAuth state, 10-minute expiry), and per-account
  Verify / Disconnect buttons (Disconnect asks for confirmation first).
- `/status` — rendered from the live health report (see §11): database
  track count, Telegram bot/webhook state, Workers AI model + response,
  Dropbox healthy/total accounts, job counts by status, owner-configured
  yes/no. No secrets or ids are rendered.
- `/errors` — last 10 `error_log` rows (code/category, stage, message
  truncated to 120 chars) plus the dead-job count.
- `/cancel` — clears a pending draft edit and a pending published-track
  edit; if neither existed, answers with the help text.

**Add Music** (`📥 Add Music`) is instructions only, deliberately
stateless: it explains the supported formats and the 20 MB limit and
tells the owner to send the file. Sending an audio file or audio
document works with or without opening it — there is no awaiting-audio
intent state to expire. Oversized files are refused before any download
(the `file_size` check in the webhook plus the `getFile`/`downloadFile`
guards).

**Progress** is one status message per draft: its id is stored in the
draft's `metadata_json` document (`status_message_id`, no schema change),
created on the downloading transition and edited in place on later
transitions (Processing metadata, Ready for review, Failed), best-effort
only — a failed edit never fails the job and never spawns extra
messages. Labels map honestly onto real states (`processing` covers
upload + AI together); nothing claims an upload or a publish until it
succeeded.

**Preview:** when validated cover bytes exist, the preview is sent as a
Telegram photo (`sendPhoto`, multipart) with the full preview text
(title/artist/album/year/genre/duration/format/file-size/status) as the
caption and the same inline keyboard; any photo failure falls back to
the text preview. The raw audio is deliberately **not** sent via
`sendAudio` (up to 20 MB re-buffered through the Worker risks
memory/time limits); the signed preview-URL button gives the owner
Range-capable playback instead. No Dropbox token, storage path, or
credential ever appears in preview text or keyboards.

Callback data carries ids and actions only, never values, in two
namespaces: `sonora:{draftId}:{action}[:field]` for draft actions
(`approve`, `edit_meta`, `edit_field`, `discard`, `cancel_edit`,
`edit_track`, `retry`) and `sonoraq:{action}:{id}:{page}` for navigation
(`nav_home`, `lib_filter`, `settings_refresh`, …) and
library/queue/Dropbox actions. Callback handlers gate on private-chat
context first (a callback from a group/supergroup, or an inline message
with no chat, is answered generically and changes nothing), then on the
owner allowlist. Both are strictly parsed; anything else is
answered generically and changes nothing. Every callback is answered —
promptly, before any slow work — including forged or stale ones. Draft
callbacks re-fetch the draft, re-check allowlist + draft ownership + state.
Published-track edit/delete callbacks re-fetch the track and require
`status='ready'` and `deleted_at IS NULL`.

## 5. Queue processing and ordering

`queue(batch, env)` in `src/index.js`, for each message:

1. Messages without a `jobId` are acknowledged. The job row is peeked
   **before** claiming: a missing job is acknowledged; a legacy import job
   without a `draft_id` (the removed channel pipeline) is finished and
   acknowledged with nothing processed.
2. **Ordering gate.** For an import job carrying a `draft_id`,
   `earlierUnfinishedDraft` checks for an earlier draft from the same owner
   still in `received`/`downloading`/`processing`. If one exists, the
   message is retried after 60 s **without** claiming or failing the job —
   no lease is burned, no attempt is counted, no error is logged. Failed
   drafts never block: they are terminal-or-retryable only via an explicit
   Retry, so a failed draft cannot stall every later draft.
3. `claimJob(db, jobId)` — a single guarded `UPDATE ... WHERE status IN
   ('queued','failed') AND (lease_until IS NULL OR lease_until < now)` that
   sets `status='running'`, increments `attempts`, and takes a 120 s lease.
   No row means already done/leased/dead → `ack()`.
4. Dispatch: `import` → `processDraft` (payload `draft_id`); `cleanup`/
   `repair` → `cleanupTrack`.
5. `result.ok === false && result.failures` → `failJob(..., 60)` then
   `retry({ delaySeconds: 60 })`, or `ack` when the job went `dead`.
6. Success → `finishJob` (`succeeded`) and `ack()`.
7. Thrown error → `failJob(..., 30)`; `retry` unless dead.

`failJob` moves the row to `dead` when `attempts >= max_attempts` (default 5,
set at enqueue) and clears `next_attempt_at`. Dead jobs are visible via
`/errors` (dead-job count) and the `jobs` table; they are **not** re-enqueued
by the cron and have no automatic retry — a failed draft is retried from
`/queue`, which creates a fresh job.

**Ordering is not provided by Queues.** Cloudflare Queues are at-least-once
and unordered; the durable guarantee is narrower: per owner, drafts are
*processed* in `owner_sequence` order because the gate in step 2 holds a
later draft until earlier unfinished drafts finish, and the sequence is
allocated atomically at creation. Do not claim strict FIFO delivery. The
gate's message-level retries are bounded by the Queue consumer's
`max_retries: 3` and the dead-letter queue `sonora-import-dlq`; a message
that exhausts those retries lands in the DLQ while its job row stays
`queued`, and the cron (below) re-enqueues the still-queued job row, so
the work is not lost — but a DLQ'd message is not itself replayed by the
Worker.

`scheduled()` runs every 15 minutes (`triggers.crons`):

- re-enqueues up to 20 `queued|failed` jobs whose lease is absent or expired
  for more than 10 minutes (sends a fresh queue message per job row);
- calls `cleanupTrack` for up to 10 tracks stuck in `deleting`.

## 6. D1 entities and state transitions

Migrations `0001_init.sql`, `0002_dropbox_only.sql`, `0003_drafts.sql`,
`0004_direct_upload_drafts.sql`, and `0005_telegram_only.sql`. Migrations
0001–0004 are untouched by the refactor. Migration 0005 is additions
only: nothing is dropped and no existing constraint is altered.

| Table | Purpose / keys |
|---|---|
| `admins` | **Retained unused.** Legacy web-management accounts; no code path reads or writes this table. |
| `sessions` | **Retained unused.** Legacy session rows; no code path reads or writes this table. |
| `sources` | **Retained unused.** Legacy channel rows; the webhook never reads this table. `tracks.source_id`/`source_sequence` columns remain for old rows. |
| `telegram_updates` | `update_id` PK — webhook dedupe; `processed_at` records handling; `status` records the outcome (`received`, `ignored`, `duplicate`, `queued`, …). |
| `drafts` | Owner DM drafts; id shared with the `tracks` row; `status` state machine (see §4.1); `idempotency_key` UNIQUE; `UNIQUE (telegram_chat_id, telegram_message_id)`; `source` CHECK still admits the legacy browser-upload value for old rows, but `createDraft` rejects any source other than `telegram_dm`; `metadata_json` (values + provenance), `lyrics` column **retained unused**, `pending_edit`, `preview_message_id`, `attempts`, `owner_sequence` (0005, nullable for legacy rows). |
| `owner_sequences` | (0005) `owner_id` PK, `last_sequence` — durable per-owner counter. |
| `pending_edits` | (0005) Published-track edits awaiting the owner's reply value: `owner_id`, `track_id`, `field` ∈ title/artist/album/year/genre. |
| `tracks` | Catalog rows; `UNIQUE (source_id, source_sequence)` (legacy), `UNIQUE (telegram_chat_id, telegram_message_id)`; Dropbox denormalized columns (`dropbox_account_id`, `dropbox_path`, cover equivalents); `language` column exists but the current pipeline never writes it (see §9). |
| `track_storage` | One row per `(track_id, provider, object_key)` with `state` and `object_type` (audio/cover), account id, content type, size; PK is that triple. Provider is restricted to `'dropbox'` since migration 0002. |
| `jobs` | Durable queue of work; `type ∈ import|transcribe|cleanup|repair` (the `transcribe` type is a legacy CHECK value; no code enqueues it); `status ∈ queued|running|succeeded|failed|dead`; lease + attempts + `max_attempts`. |
| `lyrics` | **Retained unused.** No code path reads or writes this table. |
| `dropbox_accounts` | Refresh token ciphertext+IV, cached access token, health, quota, folder, identity columns. |
| `oauth_states` | Single-use Dropbox OAuth state, 10 min TTL; 0005 adds `owner_id`, `chat_id`, `purpose`, `used_at`. The legacy `admin_id` column is retained unused (the callback inserts an empty value for it). |
| `audit_log` | **Retained unused.** No code path writes audit rows in the current pipeline. |
| `error_log` | Categorized failures; 0005 adds `code` (machine-readable, alongside `category` kept for compatibility). `recordError` falls back to a codeless insert on databases that predate 0005. |
| `settings` | Unused. |

Track status (CHECK admits `pending|processing|needs_review|ready|failed|
deleting|deleted`; the current pipeline writes `pending`, `processing`,
`ready`, `failed`, `deleting`, `deleted` — `needs_review` is a legacy value
no current code path writes):

```text
pending ──import──> processing ──> ready          (published, via approval only)
                                 └─> failed         (rejected / fatal)
ready ──DELETE──> deleting ──cleanup──> deleted
failed ──Retry (from /queue)──> received (draft) ──> processing …
```

`track_storage.state`:

```text
pending -> uploading -> stored
                     \-> failed      (recorded, retried by re-running the stage)
stored -> deleted                    (during cleanup)
```

`beginOperation` is an upsert that keeps `stored` sticky. `completeOperation`
and `failOperation` are plain updates. There is no cross-provider transaction;
consistency is per-row plus the publish gate (§4.1 step 6). `allStored` in
`src/services/storage.js` is defined but no current code path calls it; do
not describe it as the publish gate.

## 7. Import pipeline (`src/jobs/draftImport.js`)

Ordered stages for one draft, each durable so a retry only redoes unfinished
work. Bytes are never persisted between stages: a redelivery re-downloads.

1. **Load draft.** Missing → skipped, no-op. Already `awaiting_review` or
   beyond → no-op. `failed` → resumes only while `attempts < 3`, else stays
   `failed`.
2. **Download** via `telegram.getFile` + `downloadFile`. The 20 MB cap is
   enforced on the declared size and on the actual bytes. A too-large file
   is a terminal failure (`file_too_large`, owner notified); other download
   failures are recorded (`telegram_download_failed`) and thrown so the
   bounded job retry applies.
3. **Analyze.** `analyzeAudio`: `readTags` (ID3v2, FLAC, M4A/MP4, OGG
   Vorbis/Opus, WAV), `probeDuration` (MP3 frame walk, FLAC STREAMINFO,
   M4A `mvhd`, OGG/Opus last-page granule position, WAV data size / byte
   rate), and `resolveMetadata` with precedence manual → tag → Telegram
   (title/performer) → filename. Duration prefers Telegram's reported
   duration, then the probe, else `NULL` — never guessed. Anything
   unparseable returns `null`.
4. **Metadata cleanup.** `cleanMetadataWithAi` — see §9.
5. **Dropbox audio.** Path `/SONORA/audio/<trackId>/original.<ext>` where
   `ext` is one of `mp3|m4a|ogg|opus|flac|wav` (or `bin` for an unidentified
   container, stored as opaque bytes and never relabelled). The content
   type comes from `audioContentType(ext)` in `src/services/audio.js`.
   `detectAudioExtension(mime, filename)` prefers the declared MIME type
   and only falls back to the filename when the MIME type does not identify
   the container.
6. **Dropbox cover.** Optional, from embedded artwork. Path
   `/SONORA/covers/<trackId>/cover.<ext>`, where the extension follows the
   verified artwork type. A cover failure is logged and does not block
   audio. Cover art must be JPEG/PNG verified by magic bytes, ≤ 512 KiB
   and ≤ 4000 px per side; anything else is dropped while metadata is kept.
7. **Dropbox account.** `pickAccount` chooses an enabled account with
   `health ∈ (healthy, unverified)` and enough quota (1 MB headroom),
   smallest stored `quota_used` first; quota values are only as fresh as
   the last `checkAccount` run. A missing account, or a failed audio
   upload, fails the import closed: the draft/track become `failed` and
   nothing is published with a missing file.
8. **Preview.** The preview message is sent (see §4.1 step 5); only then
   does the draft move to `awaiting_review`. A concurrent job that already
   reached `awaiting_review` makes this run a no-op, so the preview is
   sent exactly once per draft.

## 8. Deletion and recovery

Deleting a published track from `/library` (confirmed inline) calls
`markDeleted`: status becomes `deleting` with `deleted_at` set, guarded by
`status != 'deleted'`, so the manifest drops the track before any provider
call. A `cleanup` job is enqueued; if enqueue fails, the failure is recorded
and the cron retry covers it.

`cleanupTrack` is idempotent:

- Dropbox audio: delete `/SONORA/audio/<trackId>/original.<ext>`, mark the
  `track_storage` row `deleted`.
- Dropbox cover: delete `/SONORA/covers/<trackId>/cover.<ext>` (per-track
  paths, so no shared-artwork counting), mark the row `deleted`.
- An object whose account is missing or disconnected is left in Dropbox and
  logged (`dropbox_delete_skipped`): disconnecting an account must not
  delete its files.
- Any failure → status stays `deleting` with `cleanup_failed: ...`, and the
  cron re-attempts (up to 10 `deleting` tracks per run).
- All succeeded → `status='deleted'`, `error=NULL`. The row is retained.

Discarding a draft reuses `cleanupTrack` and restores the draft's previous
state if deletion fails (§4.1 step 6).

## 9. Workers AI metadata cleanup

`cleanMetadataWithAi` (`src/services/metadata.js`) is the only AI step in
the pipeline. There is no speech-to-text step and no lyrics step anywhere
in the pipeline.

- Input: all current deterministic values (from `resolveMetadata`) plus
  filename/caption context, sent to the model with a JSON-only instruction
  for the six fields title/artist/album/year/genre/language.
- The model only cleans/normalizes values that already exist or
  conservatively suggests missing ones. Output is validated field by
  field (`validateAiMetadata`): string fields enforce per-field length caps
  (title/artist/album 200, genre/language 80) and reject control
  characters; the year must be an integer in `[1900, current year]`
  (note: owner *edits* validate years as 1900–2100 — a different rule in a
  different place; do not conflate them). Unverifiable output is dropped,
  not guessed.
- **Never invent a year:** an AI-suggested year for a missing year is
  accepted only when the same four-digit year appears in the
  filename/caption evidence string. Otherwise it is ignored.
- Persian/Unicode is preserved exactly (NFC normalization, whitespace
  collapsing, no translation).
- Provenance: `origin` becomes `'ai'` (rendered as `ai-suggested`) exactly
  for fields whose value the model changed or suggested; unchanged fields
  keep their input origin. A field the model returns unchanged is not
  labelled `ai-suggested`.
- AI failure (no `AI` binding, provider error, invalid output, timeout,
  rate limit, capacity, quota exhaustion) never fails the import:
  deterministic values are kept, the result carries `skipped`
  (`ai_unavailable` / `provider_error` / `invalid_output` / `timeout` /
  `rate_limit` / `capacity_unavailable` / `quota_exhausted`, classified by
  `classifyAiError` in `src/services/ai.js` without logging provider
  content), and `ai_metadata_failed` is recorded in `error_log`. The
  import continues to Dropbox upload and review. Quota/capacity failures
  never retry: the `skipped` path does not throw, so the job cannot loop
  on an exhausted allocation.
- Budget (centralized constants in `src/services/ai.js`): exactly one
  `env.AI.run` call per import (no retry loop), `max_tokens` 512, a 20 s
  timeout (`AI_TIMEOUT_MS`), and every filename/caption/context string
  truncated to 500 characters before prompt construction. The prompt
  contains text metadata only — audio bytes are never sent to the model.
  The free Workers AI Neurons allocation is finite; it is not unlimited
  free inference. When it is exhausted, cleanup falls back
  deterministically and the import continues.
- Model: `DEFAULT_METADATA_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'`
  in `src/services/ai.js`; optional `METADATA_MODEL` env override (not set
  in `wrangler.jsonc`). Verify availability in the Workers AI catalog
  before changing the default. The health check probes this same model
  under the same 20 s timeout (only the classified reason is ever
  surfaced, never provider error content).
- Boundary (verified in code): `cleanMetadataWithAi` handles all six
  fields, but `buildDraftMetadata` carries only the five draft fields
  (title/artist/album/year/genre) into the preview document, and
  `publishDraft` writes only those five plus duration to the track row.
  The cleaned `language` value is therefore not shown in the preview, not
  editable, and not stored on the published track. Do not document language
  as a published field.

## 10. Dropbox storage and OAuth

- OAuth is initiated only from Telegram: `/dropbox` creates a fresh state
  row (`oauth_states`, single-use, 10-minute expiry, bound to owner + chat
  + purpose `dropbox_connect`) and replies with a **Connect Dropbox**
  button carrying the authorize URL. `authorizeUrl` requests
  `token_access_type=offline` (a refresh token is required) and builds the
  redirect URI only from the validated Worker origin (see below).
- `handleDropboxCallback` (`GET /api/dropbox/callback`): consumes the state
  row **before** exchanging the code (a replayed callback fails even if the
  exchange would have succeeded), rejects missing/unknown/expired state
  with minimal plain text, exchanges the code, requires a refresh token,
  stores the account encrypted, and notifies the owner in Telegram on a
  best-effort basis. The browser response never contains a token.
- Redirect URI: `dropboxRedirectUri(env)` =
  `${validatePublicWorkerUrl(env)}/api/dropbox/callback` — i.e.
  `PUBLIC_WORKER_URL` + `/api/dropbox/callback`. It must be registered
  **exactly** in the Dropbox App Console. While `PUBLIC_WORKER_URL` is
  still a placeholder, `http:`, pathed, or otherwise invalid, the validator
  throws and no redirect URI is ever built from it.
- Refresh tokens are AES-GCM encrypted with a key derived from
  `TOKEN_ENCRYPTION_KEY` (SHA-256 → AES-GCM 256, random 12-byte IV).
  Ciphertext and IV are stored in separate columns. Access tokens are
  cached in D1 with `access_expires_at`; refresh happens when fewer than
  60 s remain. Tokens are never logged.
- `pickAccount` selection is quota-aware but uses **stored** quota values,
  so it is only as fresh as the last `checkAccount` run.
- Status model (`accountDisplayStatus`): `Disconnected` (disabled),
  `Not verified` (health `unverified` or anything else unrecognized),
  `Healthy` (health `healthy`), `Needs reconnect` (health `error` or
  `revoked`). Display status never exposes tokens, paths, or account ids.
- Disconnect sets `enabled=0`, overwrites the stored ciphertext/IV with the
  literal `revoked`, clears the access token, and marks health `revoked`.
  It never deletes Dropbox files and never touches `track_storage` rows.
  (It invalidates the *stored* tokens; it does not call a Dropbox revoke
  endpoint — do not claim otherwise.)
- Uploads use `mode: overwrite`, `autorename: false`, so a retried import
  writes the same ID-derived path and is idempotent. Downloads stream the
  Dropbox response body through without buffering the file in Worker
  memory; the caller's `Range` header is forwarded unchanged.
- Scopes and access type (code facts + console requirement): the code
  requests **no** `scope` parameter in the authorize URL — it asks only
  for `response_type=code`, `token_access_type=offline`, the exact
  redirect URI, and the one-time state. Dropbox therefore grants
  **whatever scopes are enabled on the app's Permissions tab**, so the
  console configuration decides what the authorization requires. The
  code needs exactly four scopes (see OPERATIONS §7): `account_info.read`,
  `files.metadata.read`, `files.content.read`, `files.content.write`.
  **No team scope may be enabled** — any Team API permission on the app
  makes Dropbox demand a work-account sign-in ("Please sign in with a
  work account"), which is what blocked the production OAuth flow.
  Storage paths are absolute root-relative (`/SONORA/...`, shared across
  accounts, no path-root handling), so the app must be **Full Dropbox**;
  an App Folder app nests files under `Apps/<name>/SONORA/...` and does
  not satisfy the architecture. Access type generally cannot be changed
  after app creation: if the production app is an App Folder app, a
  Business-API app, or otherwise unfixable in place, the owner needs a
  new app (new key/secret, console registration, secret rotation,
  redeploy, re-authorize). Tokens are per-app, and with zero connected
  accounts and no uploads yet, no D1 data is stranded — the owner
  confirms before deleting the old app.

## 11. Diagnostics

`GET /api/health` (public, CORS, no auth) returns
`{ environment: 'deployed-worker', checked_at, owner_configured, ai_model,
checks[] }`. Each check is `{ name, ok, detail|error, checked_at }`:

| Check | What it proves |
|---|---|
| `d1` | `SELECT COUNT(*) FROM tracks` succeeds; detail is the track count |
| `telegram` | `getMe` + `getWebhookInfo` from the Worker (real outbound call); detail carries bot username, webhook URL, pending count, last error |
| `workers_ai` | Round-trip on the metadata model (probed with a minimal prompt); detail carries the model id and whether it responded |
| `queues` | Binding present + job counts grouped by status |
| `dropbox` | Live `checkAccount` per enabled account (token refresh, identity, quota); disabled accounts reported as disabled without a network call |

No tokens are returned; a test asserts the bot token never appears in the
response. `/status` in Telegram renders this same report. Structured error
recording (`src/services/errors.js`) uses machine-readable codes with a
retryable flag:

| Code | Retryable |
|---|---|
| `telegram_download_failed` | yes |
| `dropbox_auth_failed` | no |
| `dropbox_upload_failed` | yes |
| `ai_metadata_failed` | yes |
| `metadata_validation_failed` | no |
| `queue_claim_conflict` | yes |
| `track_publish_failed` | no |

Recording an error must never throw into a job/webhook path, and a failed
Telegram notification never corrupts an import. `/errors` shows the last 10
`error_log` rows plus the dead-job count.

## 12. API boundaries

- Browser → Worker: `/api/manifest.json`, `/api/media/*`, `/api/health`,
  `/api/preview/*` (signed links only, for draft review).
- Telegram → Worker: `/api/telegram/webhook` (secret header).
- Browser → Dropbox OAuth: only the authorize URL handed to the owner in
  Telegram; the callback lands on the Worker, which stores the account.
- Worker → providers: Telegram Bot API, Dropbox API, Workers AI.
- No provider call is ever made by the static site or from a local build.

Best-effort areas (do not describe as guarantees): metadata AI cleanup
quality, Dropbox availability, quota freshness, Telegram delivery order
(only per-owner processing sequence is durable), and duration detection
for corrupt or truncated containers (which resolve to `null`).

## 13. Audio Studio (player DSP, PWA, desktop)

### 13.1 One graph, one source

`js/eq.js` owns the only Web Audio graph. `js/dsp.js` holds the pure
mathematics (Mid/Side matrix, RBJ biquad magnitude, seeded impulse data,
settings sanitization, profile validation, pitch detection) with no DOM
and no Web Audio objects, so it is unit-testable in Node.

```text
HTMLAudioElement (remote stream or local object URL)
  -> MediaElementAudioSource (created once; init failure = plain playback)
  -> InputGain -> Preamp -> 10x BiquadFilter (peaking, per-band freq/Q)
  -> Bass (lowshelf/peaking) -> Treble (highshelf)
  -> Stereo width (ChannelSplitter -> Mid/Side gains -> ChannelMerger;
      a stereo-forcing gain up-mixes mono to dual-mono first)
  -> Balance (StereoPannerNode) -> Spatial (dry + PannerNode, HRTF/equalpower)
  -> Ambience (dry + ConvolverNode) -> Reverb (pre-delay + ConvolverNode)
  -> Limiter (DynamicsCompressorNode) -> Master (unity gain;
      the element's volume remains the master, never double-applied)
  -> Analyser -> destination
  Meter tap: Master -> ChannelSplitter -> 2x Analyser (no output path)
```

Rules: no graph rebuild on slider moves (parameter smoothing with
`setTargetAtTime`, 0.02–0.05 s); a disabled limiter uses transparent
compressor params (ratio 1, threshold 0 dB) instead of reconnecting;
impulse responses are seeded/deterministic, cached (max 6), and rebuilt
debounced at 160 ms; spatial auto-rotation uses one `requestAnimationFrame`
loop, paused when the page is hidden and disabled under
`prefers-reduced-motion`. The EQ response curve uses live
`getFrequencyResponse()` data when the graph is running (with the actual
`sampleRate`, not a hard-coded 44100 Hz) and the RBJ fallback otherwise.
The RBJ fallback formula was corrected in this change: a one-sided `/a0`
previously inflated the centre response (6.39 dB for a 6 dB band).

A/B bypass neutralises EQ, tone, width, balance, spatial, ambience and
reverb smoothly without disconnecting anything; the limiter is explicitly
retained for output safety and the UI states this. Master volume and
transport keep working in both states.

Playback rate (0.5x–2.0x) and pitch preservation use the media element's
`playbackRate` / `preservesPitch` (with `webkit`/`moz` fallbacks, feature
detected). If pitch preservation is unsupported, the UI says so honestly.

No AudioWorklet: the graph is native nodes, so a worklet would duplicate
DSP logic for no benefit and add a second parity surface. No dual-deck
playback or crossfade: two elements/graphs would double source ownership,
risk Range/seek/local-file behaviour, and complicate recovery, for a
feature the current queue does not need. Both decisions are deliberate
deferrals, not omissions.

Two elements, one graph (direct imports only): the player owns a
second `HTMLAudioElement` that is never bound to the graph and never
plays at the same time as the first. It exists only for imported
URLs whose servers send no CORS headers: binding such a resource to
a `MediaElementSource` would output silence, and the graph
element's `crossOrigin="anonymous"` would fail the load outright.
The active element is swapped (`audioEl` points at the graph
element or the direct element; all transport, seek, volume, and
progress code follows the swap), the visualizer skips the analyser
when the direct element is active, and EQ settings do not apply to
direct playback. This is not dual-deck playback: there is still
one graph, one source at a time, and no crossfade.

No loudness normalization is claimed: the manifest contract carries no
LUFS values, so no per-track loudness is invented. A future backend field
could feed a per-track gain; none exists today.

### 13.2 Persistence

- `sonora-state-v2` is unchanged (likes, follows, playlists, history,
  player position, volume, UI). Its `eq` snapshot now mirrors the full
  audio settings for back-compatibility, but the canonical store is:
- `sonora-audio-v1` — versioned DSP settings (`{version, settings, custom}`).
  On first load it is seeded by migrating the legacy `sonora-state-v2.eq`
  snapshot and the `sonora-eq-presets` custom presets; existing custom
  presets are kept in both places. Malformed stores fall back to safe
  defaults without touching the rest of `sonora-state-v2`.
- `sonora-audio-profiles-v1` — named profiles. Import is allow-list
  validated (unknown properties dropped, ranges clamped), capped at
  64 KB, and malformed JSON is rejected. Import never touches unrelated
  state. No `aurora.*` storage keys are used anywhere.

### 13.3 Local files and direct imports

User-chosen files are played through the same `HTMLAudioElement` via
`URL.createObjectURL`, reusing seek/queue/shuffle/repeat. They live only
in memory, are never uploaded, never enter the catalog, and are never
persisted (selection does not survive a restart). Object URLs are
revoked on remove/clear; switching to a remote track keeps list URLs
alive so the local list still plays. Unsupported extensions are rejected
with a message; undecodable files surface the element error as a toast.
No `decodeAudioData` is used for any track.

Direct imports ("Import Online Music") paste a direct audio URL into
the same player without waiting for the catalog. Validation is pure
(`js/media-import.js`: absolute `http://`/`https://` only, specific
rejection reasons, audio-extension check as a warning only) and a
CORS probe (HEAD, 6 s timeout) picks the playback path: CORS-clean
URLs use the graph element, others use the graph-less direct
element with one retry from graph to direct on element error.
Imports share the local-track rules: in memory only, never
uploaded, never in the catalog, never persisted. The "Your files &
imports" section renders on the home page, the music page, and a
library tab regardless of catalog state, so a failed or slow
catalog never gates local or imported playback.

### 13.4 Visualizer

The single existing `requestAnimationFrame` loop in `startWave()` was
extended with Spectrum, Waveform, Radial and Particles modes, quality
(low/medium/high), DPR handling, and a pure frame-decision helper
(`SonoraDSP.vizFrameDecision`, tested in `tests/dsp.test.js`): while
paused, hidden, or under reduced motion the loop draws at most one
static frame and then stops, leaving the last drawn frame on the
canvas; it restarts only on play or when the page becomes visible
while playing. A `pause` listener stops the loop immediately, and
`closePlayer()` clears the pending frame id. Channel meters are the
tap in §13.1, smoothed in the engine. The loop itself is not executed
in Node tests (it needs DOM/canvas/rAF); browser behaviour remains
to be verified manually.

### 13.5 PWA

`manifest.webmanifest` uses relative `start_url`/`scope` (`./`) so the
player installs under a GitHub Pages subpath, with the SONORA theme
colours and generated PNG icons. `sw.js` caches only the app shell
(HTML/CSS/JS/manifest/icons). It never intercepts media requests
(Range/206 behaviour is preserved by pass-through), never caches API
responses. Requests to the live catalog pass directly to the Worker;
there is no static manifest or demo-data fallback. Offline, only
the shell is usable; the cloud catalog and remote media are not claimed
to be offline. Cache cleanup on activation deletes only outdated caches
owned by SONORA (the `sonora-` prefix); unrelated caches under the same
origin are preserved — see `tests/sw-cache.test.js`, which executes the
real `sw.js` against a fake Cache Storage. Audio-graph behaviour (routing,
width, dry/wet, limiter, A/B, graceful Web Audio failure) is covered
by `tests/audio-graph.test.js` against a stubbed Web Audio
implementation; no real AudioContext or audible playback has been
tested.

Both Pages workflows are kept, but only `static.yml` deploys
automatically on pushes to `main`: `jekyll-gh-pages.yml` is
manual-only (`workflow_dispatch`), so two independent
`deploy-pages` jobs can no longer race on the same `pages`
concurrency group. `.nojekyll` already exists in the repo, and
the static upload of `.` matches the current static site.

### 13.6 Desktop (Tauri 2, Linux shell, native Arch package)

`src-tauri/` holds a minimal Tauri 2 shell: `Cargo.toml`, `src/main.rs`
(desktop binary entry point), `src/lib.rs` (shared builder with the
mobile entry point for Android/iOS), `build.rs`, `tauri.conf.json`
(`frontendDist` → generated `desktop/dist`, bundle targets
`pacman`/`deb`/`appimage`/`app`, CSP allowing the player's CDN
fonts/images, `https:` manifest/media fetches and `blob:` media),
and an empty `capabilities/default.json` (no fs/shell plugins).
`scripts/stage-desktop.mjs` (Node, no bundler) copies only
`index.html`, `css/`, `js/`, `icons/`, `manifest.webmanifest` and
`sw.js` (16 files) into `desktop/dist`; the web root remains the single
source of truth. Version `0.1.2`. The Tauri CLI is pinned to `2.13.0`
(the first release with the `pacman` bundle target). CI builds five
artifact families from one config: the native Arch package in a real
Arch Linux container with `makepkg` (`arch-linux.yml`), a DEB and an
AppImage on Ubuntu 22.04 (`linux-deb-appimage.yml`), a portable
Windows EXE that needs the system WebView2 runtime
(`windows.yml`), and four Android APKs from scaffolding generated
by `cargo tauri android init` (`android.yml`). Every CI job selects
its bundle with an explicit `--bundles` flag; the config target
list is the union, not a per-job instruction. All Linux targets use
the host GTK/WebKitGTK/GStreamer libraries and plugins: the Arch
package is named `sonora-bin` and declares the host runtime
dependencies (including the GStreamer plugin packages WebKitGTK
leaves optional), the DEB declares the Ubuntu runtime names, and
the AppImage bundles no GStreamer runtime
(`bundleMediaFramework: false`). No `Cargo.lock` exists until real
cargo generates one via the dispatch-only workflow (see OPERATIONS
§15.8). The online catalog works in the desktop app through the
scoped opaque-origin CORS exception in §2 (deployed); the desktop
`Origin` header itself and catalog loading inside a real desktop
build are still unverified. The Android WebView origin is
established from Tauri framework evidence as
`http://tauri.localhost` and allowlisted in the Worker
configuration, but live confirmation inside a real Android build
is still pending, as is the Windows origin. The player renders
without waiting for the catalog: font stylesheets load
asynchronously, the manifest fetch is bounded (12 s timeout, one
retry), and local files and direct imports are independent of
catalog state (see OPERATIONS §15.10). See OPERATIONS §15.

### 13.7 Licensing assessment (Aurora / MusicBazi)

No code was copied from either source. Aurora's supplied file carries
no license header and its provenance is unknown; only its feature
concepts and parameter ranges were used, reimplemented on
`HTMLAudioElement` (its `AudioBufferSourceNode` + whole-file decode
architecture was explicitly not ported). MusicBazi's root LICENSE is
MIT, but several DSP/Android files carry GPL-3.0/AGPL notices, so no
MusicBazi source was copied or ported; only architectural ideas were
studied (pure DSP separated from DOM, one engine owning the graph,
glide smoothing, parity/golden-test method, diagnostics). SONORA's
DSP constants, presets, impulse generation and tests are its own.
