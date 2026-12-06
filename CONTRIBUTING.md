# Contributing to SONORA

SONORA is one product with two halves in one repository: a static
player at the root and a Cloudflare Worker in `cloud/worker/`, plus
a Tauri desktop/mobile shell in `src-tauri/`. Read
`docs/AGENT_GUIDE.md` first; it is the canonical context, and the
source code and configuration override documentation when they
disagree (fix the docs in the same change).

## Environment and dependencies

- Node.js 22.5 or newer for Worker work (`node:sqlite` in the
  Worker tests; developed on newer Node). Desktop CI uses Node 22
  and the Cloudflare workflow uses Node 24; both run the frontend
  suites.
- `npm` for the Worker dependency tree only (the only dependency
  is `wrangler`). There is intentionally no root `package.json`;
  the player has no framework and no bundler.
- Rust toolchain (stable) plus the system WebView for desktop
  builds: WebKitGTK 4.1 on Linux, WebView2 on Windows. Android
  builds additionally need JDK 17, the Android SDK/NDK, and the
  Rust Android targets; see `docs/OPERATIONS.md` section 15.
- Python 3 or `npx serve` for serving the static player locally.
- No production credentials are needed for any check below. All
  commands are offline-safe. Do not use live Telegram, Dropbox, or
  Cloudflare credentials in local development.

## Build, test, and format

```bash
# frontend suites (from the repository root; no browser)
node --test tests/*.test.js

# Worker suites + bundle check (from cloud/worker/)
cd cloud/worker
npm install
npm test
npm run build

# desktop staging only (generated output; never edit by hand)
node scripts/stage-desktop.mjs
```

There is no formatter configuration and no lint step in this
repository. Keep the existing style: ESM only in the Worker,
two-space indentation, short focused modules. When you change
routes, schema, environment variables, commands, or packaging,
update the matching file in `docs/` in the same change and keep
one source of truth per topic (`AGENT_GUIDE.md` for invariants,
`ARCHITECTURE.md` for flows, `DEVELOPMENT.md` for commands,
`OPERATIONS.md` for deploy and recovery). Do not add another
docs directory, a per-subsystem README, a framework or bundler
for the player, or a mandatory external AI-provider dependency.

A change is ready when: the frontend suites pass, the Worker
suites pass (when Worker code changed), the bundle check passes,
and the docs updated in the same change describe exactly what
the code does. Passing tests do not prove provider connectivity
or playback; those need the deployed checks in `OPERATIONS.md`.

## Branch and commit rules

- Work on a branch named for the change (for example
  `feature/<short-name>` or `fix/<short-name>`); do not commit
  directly to `main`.
- One logical change per commit, with a short imperative message
  (for example `fix(desktop): ...`). Keep history clean: rebase
  or squash noisy work-in-progress commits before opening a PR,
  and delete the temporary branch after merge.
- Never rewrite published history, never force-push a shared
  branch, and never commit generated output (`desktop/`,
  `src-tauri/target/`, `node_modules/`, `.wrangler/`), local
  secret files (`.dev.vars`, `.env`), or D1 dumps.
- Version `0.1.2` is the current release version. Do not bump it
  in a routine change; a version bump is its own reviewed change
  that updates `tauri.conf.json`, `Cargo.toml`, the packaging
  tests, and the docs together.

## No secrets, ever

Never commit tokens, keys, passwords, keystores, or any real
credential, and never paste one into an issue, a PR, or a chat
message. Secrets are set only through the owner's own terminal
or dashboard (`wrangler secret put`, the Cloudflare dashboard,
repository secrets for CI). If a secret is ever exposed, rotate
or revoke it at the provider first, then rotate it here; see
`docs/OPERATIONS.md` section 13. The six Worker secrets and the
Android signing secrets are listed in `OPERATIONS.md` sections 4
and 15.7; their values are never written down in this repo.

## Workflow files and binary files (web UI only)

`.github/workflows/*` files cannot be pushed through the GitHub
API (the API returns 403 on those paths), and binary files
cannot be pushed through the snapshot route either. Apply both
kinds through the GitHub web UI: open the file on the target
branch, replace the entire contents with the reviewed file (or
upload the binary), commit directly to the branch, and verify
the remote file matches byte for byte (compare size and blob
SHA where the UI shows them). Until a workflow file is applied
this way, no run of that workflow may be claimed. The same rule
applies to the RGBA icons in `icons/` and to any future binary
asset. Never work around this by weakening a workflow, skipping
its validation steps, or claiming a build that did not run.

## Pull requests

- Fill in the PR template. Describe what changed, how it was
  verified (exact test commands and counts), and what remains
  unverified.
- Read the PR's comments before acting or reporting: issue
  comments, reviews, and review threads, including bot reviews
  (for example Codex and github-advanced-security). A COMMENTED
  bot review is not an approval. Surface unresolved threads
  plainly with file and line; an unresolved thread on a merged
  PR is follow-up work, not closed work.
- Merges, deploys, tags, releases, production-data changes, and
  credential use each need their own explicit permission naming
  that step. A detailed specification or a general go-ahead is
  not permission for an irreversible step. Production deploys
  only from the upstream repository; the fork never deploys.
- Do not hide errors, weaken lint or tests, disable tests, or
  remove features to make a check pass.

## License

By contributing, you agree that your contribution is licensed
under the MIT license in `LICENSE`.
