## What changed

Describe the change in a few sentences. Link related issues.

## How it was verified

List the exact commands run and their results (for example `node --test tests/*.test.js`: counts, passes, skips with reasons). State plainly what was NOT verified (browser playback, provider connectivity, a CI build, a real device) instead of implying it.

## Review threads

- [ ] I read the PR comments, reviews, and review threads, including bot reviews. Unresolved threads are listed below with file/line, or there are none.
- [ ] A COMMENTED bot review was not treated as an approval.

Unresolved threads (if any):

## Checklist

- [ ] Docs updated in the same change where behavior, routes, schema, env vars, commands, or packaging changed.
- [ ] No secret, token, key, keystore, or credential committed or pasted.
- [ ] No workflow file or binary file was pushed through the API; workflow/binary changes were applied through the web UI and verified byte for byte, or are listed below as still needing that step.
- [ ] No merge, deploy, tag, release, or production-data change is claimed or requested by this PR alone; each such step needs its own explicit permission.
- [ ] Version `0.1.1` unchanged, unless this PR is the reviewed version bump (then `tauri.conf.json`, `Cargo.toml`, tests, and docs all agree).
