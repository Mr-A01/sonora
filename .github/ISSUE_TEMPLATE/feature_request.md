---
name: Feature request
about: Propose a change to the player, the Worker, or a desktop/mobile build
title: "feat: "
labels: [enhancement]
---

## Problem

What task or limitation motivates this? State the concrete situation, not a general wish.

## Proposal

What should change, in concrete terms? Name the surface (player UI, Worker route, packaging target, docs) and the expected behavior.

## Constraints to respect

- [ ] No framework or bundler for the player.
- [ ] No mandatory external AI provider; Workers AI metadata cleanup stays the only AI step.
- [ ] No web management UI; Telegram stays the only management interface.
- [ ] No new secret or credential flow unless the owner explicitly approves it.
- [ ] If this touches packaging: no bundled runtime unless the trade-off (size, maintenance) is stated in `docs/OPERATIONS.md` section 15.

## Alternatives considered

What else did you consider, and why is this proposal better?

## Verification

How would this be verified? Name the test, the CI job, or the manual check on a real device or machine.
