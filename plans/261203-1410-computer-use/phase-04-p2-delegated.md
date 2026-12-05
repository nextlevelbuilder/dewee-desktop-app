---
phase: 4
title: "P2 delegated attended foreground control and human takeover"
issue: 18
status: pending
---

# Phase 04: P2 delegated (#18)

## Context

[#18](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/18) is mode B: an explicit, time-limited, attended foreground grant for a selected desktop or session, with global input arbitration and human takeover. An app or window grant never upgrades to it automatically. Since the [2026-12-05 decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361) it is the main line: whole-computer capture plus pointer and keyboard, macOS and Linux first, then Windows. The testable parity list is in [ADR 0007](../../docs/adr/0007-device-broker.md).

## Exit gate

Dark merges: the parity list on fixture windows and virtual displays per provider, with an independent security review per provider. Release: the physical supported-capability matrix (the owner's MacBook run for macOS; physical GNOME and KDE Wayland for Linux; Windows later); foreground demo; takeover during drag and key-down; disconnect, lock, permission revoke, replay and uncertain-effect cases; conflict queue; independent offline stop p95 <=250 ms; approval policies with no silent escalation; independent review and a release gate per OS capability.

## Dependencies

- Phase 02 broker foundation merged (#218, #220, #221, #223). Phase 03 is no longer a prerequisite; it refines this phase later.
- Upstream: a fresh-grant rule for foreground sessions with a defined freshness window, mode carried on every command so a lower-mode grant cannot drive a foreground session, and the store-backed exclusive-input lease with a fencing token (also listed for phase 03). None exists upstream as of 2026-12-03. The device relay, install identity and command contract are owned upstream; until they land, the owner's MacBook run uses a dark self-test panel on fixture windows the app opens itself, with actions the person picks; it is never the model loop ([follow-up decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434972413)).
- Physical hardware before any release claim: the owner's MacBook for macOS; physical Linux GNOME and KDE Wayland is an open release gate.

## Acceptance criteria

- [ ] Separate delegated grant: selected desktop or session, time-limited, explicit attended consent at the target device.
- [ ] Global mouse, keyboard and clipboard arbitration; no background job competes for global input during a delegated session.
- [ ] Human pause, takeover, stop and revoke release all held keys and buttons; resume re-observes and needs fresh authority.
- [ ] Secure desktops, permission prompts, elevation, lock screen and unsupported compositors are denied. The lock screen and secure input are refused before any effect with failure codes `screen_locked` and `secure_input` of the proposed device contract in #218, never driven ([screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211)).
- [ ] "Keep awake while an agent is working": opt-in, per session, off by default. While a grant is active it prevents idle sleep and auto-lock (a macOS power assertion, for example `IOPMAssertionCreateWithName`; the API choice is design; Linux/Windows equivalents); the decision lets it be time-limited, and always adding a time limit is coordinator design; the indicator stays visible; a manual lock or the person's input still stops or pauses the agent; the UI states plainly that the computer stays unlocked.
- [ ] Offline stop p95 <=250 ms, measured independently.
- [ ] Web/PWA may request a session through the Gateway; consent, takeover and stop stay trusted at the device.

## What can start now

The provider-neutral action table, provider trait and fake provider, then the macOS provider, then the Linux provider, each dark, reachable only through the broker's policy path, and usable only with a staging-only `computer_use` server switch plus on-device consent. Keep-awake is part of the provider work (coordinator design). After the macOS and Linux providers, #19 gets a headless virtual session on the same Linux machine (phase 05).

## Risks

- Held input after a crash or disconnect. Mitigation: release-all is part of the provider contract and is tested on every exit path.
- Remote request mistaken for local consent. Mitigation: consent UI is native and trusted; a browser session never substitutes for it.
