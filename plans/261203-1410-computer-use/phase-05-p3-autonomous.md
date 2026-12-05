---
phase: 5
title: "P3 autonomous isolated desktop"
issue: 19
status: pending
---

# Phase 05: P3 autonomous (#19)

## Context

[#19](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/19) is mode C: agent work on a desktop the person is not using. In step (b) that is an agent-owned disposable or explicitly persistent isolated desktop with a remote broker speaking the same typed protocol, in its own trust domain. The user's computer may be offline. It never becomes unattended control of a personal desktop. It does not block A, B or the core MVP. Since the [screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211) it has two steps: (a) a headless virtual session on the same Linux machine, which runs under the same OS user by decision, so its isolation is a separate display and its own grant, not a separate trust domain; (b) a cloud or DevBox VM. The own-trust-domain, remote-broker, infrastructure-budget and no-inherited-user-session criteria below apply to step (b). Design: [Computer Use, isolated desktop](../../docs/COMPUTER-USE.md#isolated-desktop-c).

## Exit gate

Step (a) is gated like the phase 04 providers: dark, staging-only switch plus on-device consent, an offline stop, and an independent security review. For step (b), two gates in order. First, the owner accepts infrastructure and budget before any implementation. Then: a real isolated desktop end-to-end with host isolation and security, quota, time and cost budgets, termination and cleanup, recovery and unknown outcome, cross-tenant denial, no host or personal data leakage, capability discovery, a user-offline demo, and an independent security review before enablement.

## Dependencies

- Step (a): phase 04 macOS and Linux providers, and the same gates as those providers: a staging-only server switch, explicit consent on the device, an offline stop and an independent security review ([coordinator decision](https://github.com/nextlevelbuilder/dewee-desktop-app/pull/215#issuecomment-7435819040)). Step (b): phase 03 and phase 04 evidence.
- Step (b): upstream isolated-desktop feasibility, an open design gate as of 2026-12-03. A gVisor coding sandbox is not automatically a desktop VM; reuse of DevBox concepts follows feasibility, not assumption.
- Step (b): owner infrastructure and budget decision.
- Order ([screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211)): after the macOS and Linux providers (#18; this placement is coordinator design)), first a headless virtual session on the same Linux machine (Xvfb or a headless Wayland compositor under the same user, its own display, its own grant), then a cloud or DevBox VM, after the upstream feasibility gate above. macOS has no public API for a second hidden desktop, so on a Mac unattended work means the VM path. Unattended work while the person's screen is locked comes here, never to their locked session.

## Acceptance criteria

- [ ] Remote broker implements the same versioned protocol with a separate workload identity and explicit grants; no host access, no inherited user session or credentials, no silent fallback.
- [ ] Lifecycle, activity, target, approvals, stop, cost and quotas, task progress and private artifacts visible in web/PWA and desktop.
- [ ] Optional live view is a separate read grant and never grants input.
- [ ] Persistence, network, storage, scheduling and retention are explicit policy; nothing is always-on by default.
- [ ] Cross-tenant and host negative tests; termination and cleanup; uncertain outcomes reconciled.

## What can start now

Nothing in code. Feasibility input to the upstream design gate is welcome, as documents.

## Risks

- Cost and infrastructure dominate this phase. Mitigation: no step (b) build before the owner's budget acceptance. Step (a) runs on the person's own machine and is gated like the phase 04 providers.
- Isolation assumed from a coding sandbox. Mitigation: separate feasibility and threat model for desktop guests.
