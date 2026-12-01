# Copilot instructions

Project context and invariants: [`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md).
Details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md),
[`docs/OPERATIONS.md`](docs/OPERATIONS.md).

- Static player at repo root (`index.html`, `css/`, `js/`, `audio/`). No bundler,
  no framework, no build step. Do not restructure it.
- Cloudflare Worker lives in `cloud/worker/` and must stay independently
  buildable: `cd cloud/worker && npm test && npm run build`.
- There is no web management UI and no admin SPA: Telegram is the only
  management interface. Do not add one.
- All technical documentation stays in the single root `docs/` directory.
- Source and `wrangler.jsonc` override documentation; verify before assuming.

Invariants that must not be weakened:

- Queue messages carry identifiers only (`{ jobId, draftId }` /
  `{ jobId, trackId }`) — never audio, tokens, or large payloads.
- D1 is authoritative; publishing requires `status='ready'`, Dropbox audio
  `stored`, title, artist, and a non-null duration. Unknown duration is `NULL`, never `0`.
- Deletion sets `status='deleting'` before any provider cleanup.
- There is no lyrics or transcription processing: no Whisper, no Groq,
  no transcript cleanup. Workers AI metadata cleanup is the only AI
  step in the pipeline.
- Provider calls happen only inside the Worker. Tests and builds must stay
  offline (mocked providers, `node:sqlite` D1 shim).
- Never commit `.dev.vars`, real tokens, or generated artifacts
  (`node_modules/`, `.wrangler/`).
