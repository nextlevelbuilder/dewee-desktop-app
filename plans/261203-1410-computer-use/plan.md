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

- **Providers merge dark, after the broker foundation** (decided 2026-12-05, [decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361)). A provider is reachable only through the broker's policy path. Using it in a public beta needs both a staging-only server switch and explicit consent on the device; stop works offline; nothing is on by default. Before the first provider merges, the broker must also recompute the parameters digest (SHA-256 over the RFC 8785 form of `args`) at the effect and refuse a mismatch (code `approval_mismatch`, added by the upstream contract update that the action table PR vendors), and a stopped agent or resource lane may reopen only for a grant carrying a `consent_id` this device minted after the stop ([coordinator decisions](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7438701072), [stopped lanes](https://github.com/nextlevelbuilder/dewee-desktop-app/pull/223#issuecomment-7438942632)).
- **Physical evidence before any release claim** on macOS (the owner's MacBook run), Windows and Linux (named GNOME and KDE Wayland sessions; an open release gate). Dark merges use fixture windows and virtual displays. Results from CI runners or VMs are labelled VM/CI evidence and never count as physical evidence.
- **Default-off, no production enablement.** Staging only. Every privileged surface ships dark behind central upstream flags and typed capability negotiation; the kill switch wins.
- **Independent security review** before any dependency is bundled and before any phase is enabled. The implementing session never reviews its own work.
- **Security hard gates outrank the weighted score.** A candidate or capability that fails isolation, stop, signing, licensing or OS support is disabled or replaced, never shipped on its score.
- **No silent escalation.** No automatic A to B, no broader target or provider fallback, no unattended personal desktop. The one exception is opt-in keep-awake while an agent works under an active grant: it avoids idle sleep and auto-lock, never bypasses a lock, and a manual lock still stops the agent.

## Phases

| Phase | Issue | Exit gate | Depends on | Status |
| --- | --- | --- | --- | --- |
| [01 P0 technology validation](phase-01-p0-technology-validation.md) | #15 | Owner accepts or rejects the go/no-go in D11 / ADR 0007 after independent security review | Owner prioritisation (met 2026-12-03) | Done: accepted by the coordinator under the owner's delegation (2026-12-05) |
| [02 P1 foundation](phase-02-p1-foundation.md) | #16 | Scoped browser and chosen-folder demo plus negative suite on reference environments; independent review | 01 accepted; native sign-in; upstream protocol, grant and relay contracts | In progress: the broker foundation (#218, #220, #221, #223) merged dark on 2026-12-05; the action table is next |
| [03 P1 collaborative](phase-03-p1-collaborative.md) | #17 | Collaborative background workflow on each supported OS, concurrency and stop evidence, owner release decision for partial support | 04 shipped dark on macOS and Linux (later refinement) | Blocked |
| [04 P2 delegated](phase-04-p2-delegated.md) | #18 | Parity list per OS on fixtures and virtual displays, offline stop p95 <=250 ms, independent security review per provider; physical evidence before release | 02 foundation merged | Next (main line), after 02 merges |
| [05 P3 autonomous](phase-05-p3-autonomous.md) | #19 | (a) Headless Linux session under the same user, gated like phase 04 providers; (b) owner infrastructure and budget acceptance, then isolated VM desktop end-to-end with host isolation evidence | (a) 04 macOS and Linux providers; (b) 04 and 03 evidence, upstream isolated-desktop feasibility, owner budget | Blocked |

```mermaid
flowchart LR
  P0[01 P0 #15<br/>owner go/no-go] --> F[02 P1 foundation #16]
  F --> B[04 delegated #18<br/>main line]
  B --> A[03 collaborative #17<br/>later refinement]
  B --> Ca[05 #19 step a<br/>headless Linux session]
  B --> Cb[05 #19 step b<br/>isolated VM]
  A --> Cb
  U1[Upstream protocol, grant,<br/>lease and relay contracts] -.-> F
  U2[Upstream isolated desktop<br/>feasibility + owner budget] -.-> Cb
```

## What may start now

| Work | Allowed now? | Why |
| --- | --- | --- |
| P0 research, spike outside the app workspace, report, Proposed ADR | Yes | That is P0 itself |
| Threat model, protocol proposal and fixture drafts as docs | Yes | Documents, no desktop control |
| Driver-independent #16 code in `dev`: the broker foundation (#218, #220, #221, #223) and the other driver-independent #16 items | **Yes, dark** (decided 2026-12-05) | After a code check that no release build can switch it on, a merge with current `dev`, and fresh independent QA (conditions carried over from item 5 of the [earlier decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)) |
| macOS and Linux providers in `dev` | **Yes, dark** (decided 2026-12-05) | After the foundation; staging-only server switch plus on-device consent; independent security review per provider; tests on fixture windows or virtual displays only |
| #18 delegated foreground on macOS and Linux | **Yes** (main line since 2026-12-05) | #17 background-first becomes a later refinement; #19 step (a) follows the macOS and Linux providers, step (b) waits for the owner's infrastructure decision ([coordinator decision](https://github.com/nextlevelbuilder/dewee-desktop-app/pull/215#issuecomment-7435819040)) |

## Acceptance for this plan

- Each phase file states its exit gate, dependencies (including upstream contracts), acceptance criteria and what can and cannot start now.
- Every #16 item records whether it is independent of the P0 driver choice and whether its upstream contract exists, checked read-only on 2026-12-03.
- Proposed names, targets and contracts are labelled as proposals; nothing here claims an implemented or verified capability.

## Questions for the owner

Questions 1 and 2 were answered on 2026-12-05 by the coordinator under the owner's delegation ([decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361)), which supersedes the same-day least-enabling answers.

1. ~~May driver-independent #16 work merge to `dev`, dark and default-off, before P0 acceptance?~~ Yes, dark, after the code check, a merge with current `dev` and fresh independent QA (conditions carried over from item 5 of the [earlier decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)).
2. ~~Decide per OS now, or hold?~~ macOS and Linux first on public, consented APIs; Windows after, re-scoped. The owner's MacBook run is the physical macOS evidence; physical Linux GNOME and KDE Wayland stays an open release gate.

Still the owner's call: any release or production enablement, and the kept limits listed in ADR 0007.
