---
phase: 3
title: "P1 collaborative background control and adaptive concurrency"
issue: 17
status: pending
---

# Phase 03: P1 collaborative (#17)

## Context

[#17](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/17) is mode A: scoped background control of an app or window while the person keeps working, on macOS, Windows and Linux, with capability discovery and adaptive concurrency. Since the [2026-12-05 decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361) it is a later refinement of mode B (#18), which is the main line. Only providers proven in P0 are used. Design: [Computer Use, adaptive concurrency](../../docs/COMPUTER-USE.md#adaptive-concurrency).

## Exit gate

On named physical macOS, Windows and Linux configurations: a minimal useful collaborative workflow on each supported platform, simultaneous user activity preserved, independent sessions verified and conflicting sessions queued, revoke and stop under load p95 <=250 ms, redacted evidence, independent review. Where a platform lacks safe background control, only verified scoped capabilities are exposed and the owner records a release decision. Mode B is never used silently as a fallback for a background grant.

## Dependencies

- Phase 01 accepted (provider per OS).
- Phase 02 gate (broker, grants, consent, stop, protocol).
- Phase 04 (#18) providers shipped dark on macOS and Linux; this phase refines them.
- Upstream: store-backed lease with a fencing token for exclusive global input, resource-aware admission and queues, and capability vocabulary for desktop observe and control. None exists upstream as of 2026-12-03.
- Physical hardware for all three OS families, including GNOME and KDE Wayland.

## Acceptance criteria

- [ ] Capability discovery reports OS, build, app, compositor and provider version, target isolation, read/control/background/foreground and concurrency limits. No inferred parity.
- [ ] Accessibility and semantic actions first; selected-surface screenshot fallback within the existing grant; no automatic foreground or broader target or provider fallback.
- [ ] Serialized first; concurrent independent resources enabled only after tests prove isolation.
- [ ] Hierarchical locks (device, application, window, tab, document): shared read, exclusive write, clipboard and global input exclusive; modal ancestry checked; deterministic lock order; bounded fair queues; deadlines; cancellation; generation fencing; human priority; no locks held across model waits where avoidable; re-observe and revalidate before every effect.
- [ ] Stale element, modal, DPI and multi-monitor, Unicode and Vietnamese, race, clipboard and foreground escalation tests.
- [ ] Per-agent, per-session, per-resource and global stop; revoke and stop under load p95 <=250 ms.
- [ ] Conflict, unsupported, permission and degraded states explained in web/PWA and desktop; background execution stays with the native broker.

## What can start before owner P0 acceptance

Nothing in code. Test-plan drafts and the capability-matrix template may be written as documents.

## Risks

- A platform may have no safe background path (for example, Wayland input through portals is not scoped to a window). Mitigation: expose only verified scoped capabilities there and get an owner release decision; do not fall back to B.
- Distinct windows may share app state. Mitigation: app-level lock where state is shared; unknown isolation serializes or denies.
