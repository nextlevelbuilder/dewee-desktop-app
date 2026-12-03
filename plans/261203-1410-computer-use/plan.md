---
title: "Computer Use: P0 technology decision through P3 isolated desktop"
description: "Dependency-ordered phases for the Computer Use epic (#12): P0 #15, P1 foundation #16, P1 collaborative #17, P2 delegated #18, P3 autonomous #19."
status: pending
priority: P1
effort: "5 phases; each independently gated; throughput measured from accepted PRs (D18), no hour estimates"
branch: docs/computer-use-plan
tags: [computer-use, device-broker, d11, adr-0007, security, cross-platform]
created: 2026-12-03
---

# Computer Use (#12)

On 2026-12-03 the owner made Computer Use the next important feature and asked for it to be planned and started (decision recorded on [#12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12)). That decision changes the order of work, not the gates. Product direction is in [Computer Use](../../docs/COMPUTER-USE.md), [ADR 0007](../../docs/adr/0007-device-broker.md), [D11](../../DECISIONS.md) and PRD R24–R26. Gate evidence goes to the [evidence ledger](../EVIDENCE.md).

A bare `#N` is an issue or PR in this repository. Upstream Dewee dependencies are described by what they provide and are tracked privately; this plan cites no upstream numbers.

## Standing gates (apply to every phase)

- **No driver and no desktop-controlling code in `dev`** until the owner explicitly accepts the P0 go/no-go in D11 / ADR 0007. Until then, a provider may run only in spike code outside the app workspace.
- **Physical evidence on macOS, Windows and Linux** (named GNOME and KDE Wayland sessions). Results from CI runners or VMs are labelled VM/CI evidence and never count as physical evidence.
- **Default-off, no production enablement.** Staging only. Every privileged surface ships dark behind central upstream flags and typed capability negotiation; the kill switch wins.
- **Independent security review** before any dependency is bundled and before any phase is enabled. The implementing session never reviews its own work.
- **Security hard gates outrank the weighted score.** A candidate or capability that fails isolation, stop, signing, licensing or OS support is disabled or replaced, never shipped on its score.
- **No silent escalation.** No automatic A to B, no broader target or provider fallback, no unattended personal desktop.

## Phases

| Phase | Issue | Exit gate | Depends on | Status |
| --- | --- | --- | --- | --- |
| [01 P0 technology validation](phase-01-p0-technology-validation.md) | #15 | Owner accepts or rejects the go/no-go in D11 / ADR 0007 after independent security review | Owner prioritisation (met 2026-12-03) | In progress |
| [02 P1 foundation](phase-02-p1-foundation.md) | #16 | Scoped browser and chosen-folder demo plus negative suite on reference environments; independent review | 01 accepted; native sign-in; upstream protocol, grant and relay contracts | Not started |
| [03 P1 collaborative](phase-03-p1-collaborative.md) | #17 | Collaborative background workflow on each supported OS, concurrency and stop evidence, owner release decision for partial support | 01 accepted, 02 gate | Not started |
| [04 P2 delegated](phase-04-p2-delegated.md) | #18 | Physical foreground and takeover matrix per OS, offline stop p95 <=250 ms, independent review | 03 gate | Not started |
| [05 P3 autonomous](phase-05-p3-autonomous.md) | #19 | Owner infrastructure and budget acceptance, then isolated desktop end-to-end with host isolation evidence | 03 and 04 evidence; upstream isolated-desktop feasibility | Not started |

```mermaid
flowchart LR
  P0[01 P0 #15<br/>owner go/no-go] --> F[02 P1 foundation #16]
  F --> A[03 P1 collaborative #17]
  P0 --> A
  A --> B[04 P2 delegated #18]
  A --> C[05 P3 autonomous #19]
  B --> C
  U1[Upstream protocol, grant,<br/>lease and relay contracts] -.-> F
  U2[Upstream isolated desktop<br/>feasibility + owner budget] -.-> C
```

## What may start before the owner accepts P0

| Work | Before acceptance? | Why |
| --- | --- | --- |
| P0 research, spike outside the app workspace, report, Proposed ADR | Yes | That is P0 itself |
| Threat model, protocol proposal and fixture drafts as docs | Yes | Documents, no desktop control |
| Driver-independent #16 code in `dev` (broker lifecycle, identity, files, browser scope) | **Owner decision** | #12 bars only desktop-controlling code; #16 says it starts "after P0". See [phase 02](phase-02-p1-foundation.md#what-can-start-before-owner-p0-acceptance) |
| Any provider, driver dependency or desktop observe/control code in `dev` | No | Standing gate |
| #17, #18, #19 implementation | No | Each needs the previous gate |

## Acceptance for this plan

- Each phase file states its exit gate, dependencies (including upstream contracts), acceptance criteria and what can and cannot start before owner P0 acceptance.
- Every #16 item records whether it is independent of the P0 driver choice and whether its upstream contract exists, checked read-only on 2026-12-03.
- Proposed names, targets and contracts are labelled as proposals; nothing here claims an implemented or verified capability.

## Questions for the owner

1. May driver-independent #16 work merge to `dev`, dark and default-off, before P0 acceptance, or must it wait as #16's text says? ([phase 02](phase-02-p1-foundation.md#what-can-start-before-owner-p0-acceptance))
2. P0 cannot produce physical macOS or Linux evidence on the available hardware. Should the go/no-go be decided per OS (Windows now, macOS and Linux later), or held until physical machines are available? ([phase 01](phase-01-p0-technology-validation.md))
