---
phase: 5
title: "P3 autonomous isolated desktop"
issue: 19
status: pending
---

# Phase 05: P3 autonomous (#19)

## Context

[#19](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/19) is mode C: an agent-owned disposable or explicitly persistent isolated desktop with a remote broker speaking the same typed protocol, in its own trust domain. The user's computer may be offline. It never becomes unattended control of a personal desktop. It does not block A, B or the core MVP. Design: [Computer Use, isolated desktop](../../docs/COMPUTER-USE.md#isolated-desktop-c).

## Exit gate

Two gates in order. First, the owner accepts infrastructure and budget before any implementation. Then: a real isolated desktop end-to-end with host isolation and security, quota, time and cost budgets, termination and cleanup, recovery and unknown outcome, cross-tenant denial, no host or personal data leakage, capability discovery, a user-offline demo, and an independent security review before enablement.

## Dependencies

- Phase 03 and phase 04 evidence.
- Upstream isolated-desktop feasibility, an open design gate as of 2026-12-03. A gVisor coding sandbox is not automatically a desktop VM; reuse of DevBox concepts follows feasibility, not assumption.
- Owner infrastructure and budget decision.
- Order ([screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211)): after the macOS and Linux providers (#18), first a headless virtual session on the same Linux machine (Xvfb or a headless compositor, its own display, its own grant), then a cloud VM, coordinated upstream. On macOS this means the VM path. Unattended work while the person's screen is locked comes here, never to their locked session.

## Acceptance criteria

- [ ] Remote broker implements the same versioned protocol with a separate workload identity and explicit grants; no host access, no inherited user session or credentials, no silent fallback.
- [ ] Lifecycle, activity, target, approvals, stop, cost and quotas, task progress and private artifacts visible in web/PWA and desktop.
- [ ] Optional live view is a separate read grant and never grants input.
- [ ] Persistence, network, storage, scheduling and retention are explicit policy; nothing is always-on by default.
- [ ] Cross-tenant and host negative tests; termination and cleanup; uncertain outcomes reconciled.

## What can start now

Nothing in code. Feasibility input to the upstream design gate is welcome, as documents.

## Risks

- Cost and infrastructure dominate this phase. Mitigation: no build before the owner's budget acceptance.
- Isolation assumed from a coding sandbox. Mitigation: separate feasibility and threat model for desktop guests.
