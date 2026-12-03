---
phase: 4
title: "P2 delegated attended foreground control and human takeover"
issue: 18
status: pending
---

# Phase 04: P2 delegated (#18)

## Context

[#18](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/18) is mode B: an explicit, time-limited, attended foreground grant for a selected desktop or session, with global input arbitration and human takeover. An app or window grant never upgrades to it automatically.

## Exit gate

Physical macOS, Windows and Linux supported-capability matrix; foreground demo; takeover during drag and key-down; disconnect, lock, permission revoke, replay and uncertain-effect cases; conflict queue; independent offline stop p95 <=250 ms; approval policies with no silent escalation; independent review and a release gate per OS capability.

## Dependencies

- Phase 03 gate (#17 accepted).
- Upstream: a fresh-grant rule for foreground sessions with a defined freshness window, mode carried on every command so a lower-mode grant cannot drive a foreground session, and the exclusive-input lease from phase 03. None exists upstream as of 2026-12-03.
- Physical hardware for all three OS families.

## Acceptance criteria

- [ ] Separate delegated grant: selected desktop or session, time-limited, explicit attended consent at the target device.
- [ ] Global mouse, keyboard and clipboard arbitration; no background job competes for global input during a delegated session.
- [ ] Human pause, takeover, stop and revoke release all held keys and buttons; resume re-observes and needs fresh authority.
- [ ] Secure desktops, permission prompts, elevation, lock screen and unsupported compositors are denied.
- [ ] Offline stop p95 <=250 ms, measured independently.
- [ ] Web/PWA may request a session through the Gateway; consent, takeover and stop stay trusted at the device.

## What can start before owner P0 acceptance

Nothing in code. Takeover and stop test scenarios may be drafted as documents.

## Risks

- Held input after a crash or disconnect. Mitigation: release-all is part of the provider contract and is tested on every exit path.
- Remote request mistaken for local consent. Mitigation: consent UI is native and trusted; a browser session never substitutes for it.
