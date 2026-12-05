# AGENTS.md

Entry point for coding agents working in this repository.

1. Read [`docs/AGENT_GUIDE.md`](docs/AGENT_GUIDE.md) — canonical context,
   invariants, data contracts, known limitations.
2. Use [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
   [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md), and
   [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for details.
3. The actual source and configuration override all documentation. If they
   disagree, verify the code and update the docs in the same change.

Layout: static player at the root (`index.html`, `css/`, `js/`; no `audio/`
directory and no static catalog fallback), the Cloudflare backend in
`cloud/worker/` (independently buildable), the Tauri desktop/mobile shell in
`src-tauri/`, all technical docs in `docs/`. There is no web management UI
and no admin SPA: Telegram is the only management interface.

Do not add a second documentation directory, a per-subsystem README, a framework
or bundler for the player, or a mandatory external AI-provider dependency.
Groq was fully removed in the December 2026 Telegram-only refactor; Workers AI
metadata cleanup is the only AI step in the pipeline.

Quick checks:

```bash
node --test tests/*.test.js        # frontend suites, from the repository root
cd cloud/worker && node --test tests/*.test.js && npm run build
```
