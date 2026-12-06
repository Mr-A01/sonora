---
name: Bug report
about: Report a reproducible problem in the player, the Worker, or a desktop/mobile build
title: "bug: "
labels: [bug]
---

## What happened

Describe what you did, what you expected, and what actually happened. Include the exact error text or behavior; do not paraphrase an error you can quote.

## Where it happened

- [ ] Web player (GitHub Pages / local static server)
- [ ] Cloudflare Worker (Telegram bot / catalog / media)
- [ ] Desktop: Arch package / DEB / AppImage (state which one)
- [ ] Desktop: Windows portable EXE
- [ ] Android APK (state the ABI variant and device/Android version)

## Reproduction steps

1.
2.
3.

## Version and environment

- SONORA version (for example `0.1.1`, or the commit SHA):
- Browser and version, or OS and version (for desktop/mobile):
- Catalog state (empty catalog, one track, many tracks) if relevant:

## Evidence

Paste logs, `GET /api/health` output (redact nothing by editing values; omit secrets entirely), or screenshots that show the problem. If the problem is a catalog or playback failure, state whether local-file playback worked in the same build.

## Checklist

- [ ] I did not paste any token, key, password, or other secret in this report.
- [ ] I checked that this is not already reported in an open issue.
- [ ] For a desktop/mobile issue: I verified the download hash against its `.sha256` sidecar (or I state that I did not).
