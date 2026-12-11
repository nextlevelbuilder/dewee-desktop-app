---
phase: 2
title: "P1 foundation: Device Broker, scoped browser and files, governance"
issue: 16
status: in-progress
---

# Phase 02: P1 foundation (#16)

## Context

[#16](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/16) builds the separately supervised least-privilege Rust Device Broker, trusted native consent and stop, per-install identity, the outbound relay, the shared typed protocol, governance, and the first two providers that do not control a desktop: the existing Dewee Browser Relay and scoped native files. Design: [Computer Use](../../docs/COMPUTER-USE.md), [architecture](../../docs/ARCHITECTURE.md) (`crates/device-broker/` holds the broker foundation, merged dark on `dev` since #220).

## Exit gate

Scoped browser and chosen-folder demo on the reference environments, with the negative suite below passing, redacted trace and CLI/MCP/CCP/RGD parity or explicit N/A, and an independent review. No desktop control in this phase.

## Dependencies

- Phase 01 accepted: done on 2026-12-05 by the coordinator under the owner's delegation ([decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361)). This foundation merges first; providers come after it and are reachable only through its policy path.
- Native sign-in and framework prerequisites: desktop sign-in is implemented against the published client OAuth contract and not yet verified against a live server ([desktop sign-in](../../docs/DESKTOP-SIGN-IN.md)); Tauri 2 remains the framework under evaluation.
- Upstream Dewee contracts, listed per item below. Checked read-only on 2026-12-03 against the head of the upstream default branch: a code search found no Computer Use, desktop grant or lease contract. The upstream protocol design for P0–P2 is an open design gate. Upstream's connected-browser relay already has a command receipt lifecycle (ACK distinct from result, `outcome_unknown`, no replay) that the design names as the reuse point.

## Items: driver independence and upstream contract

"Independent of driver" means the item's design and code do not change with the P0 provider choice. "Upstream contract" is the state of the Dewee-side contract the item needs.

| # | Item | Independent of P0 driver choice? | Upstream contract exists? |
| --- | --- | --- | --- |
| 1 | Broker process: supervised lifecycle, kill path, crash restart, private authenticated IPC (inherited pipes), no inbound listener | Yes for the broker. If a sidecar driver is chosen, the broker must also supervise that process; the supervision interface should allow a child provider either way | N/A (local) |
| 2 | Per-install identity: key in OS secure storage, proof of possession, rotation, revoke; enrollment grants nothing | Yes | **No** for desktop installation identity. Connected-browser device enrolment exists upstream; a first-party desktop install identity is not written |
| 3 | Outbound authenticated device relay, separate audience from the desktop sign-in and from browser credentials | Yes | **No.** The first-party client relay deliberately has no browser or device routes; a separate device scope is proposed upstream, not implemented |
| 4 | Versioned typed command/result protocol: ACK vs result vs `outcome_unknown`, grants bound to tenant/principal/agent/session/mode/resource/actions/expiry/policy epoch/lease generation | Envelope: yes. The provider-neutral desktop action table follows the ADR 0007 parity list and starts in phase 04 | **No.** Design gate open upstream; reuse of the browser relay receipt lifecycle proposed |
| 5 | Governance: strict, session and adaptive (proposed default) modes; dimensions workspace, agent, device, app/resource, action, risk; deny overrides; unknown risk asks or denies | Yes | **No** |
| 6 | Trusted native consent, indicator, pause and stop; independent offline stop lane | UI and stop lane: yes. Releasing held input on stop depends on the provider exposing release-all | Local part N/A; server-side stop propagation needs item 4 |
| 7 | Scoped browser via the existing Dewee Browser Relay, exact origin and tab, no managed fallback | Yes | **Partial.** The browser relay exists upstream; a first-party route to it does not |
| 8 | Scoped native files: Rust handles, realpath, symlink and TOCTOU safety, read and write grants | Yes | **No** file grant contract |
| 9 | Device and grant management UI (list, revoke) for web/PWA and desktop | Yes. Screens exist from #38 and #57 | **Partial.** The operations exist upstream for connected browsers; the first-party read-and-revoke slice is open upstream |
| 10 | Negative suite: wrong tenant, agent and resource; expired or revoked grant; network partition; broker crash; locked desktop; private IPC | Mostly. Locked-desktop behaviour per OS is platform-specific, not driver-specific | Needs items 2–5 |
| 11 | Signed provider and packaging: code signing, notarization, TCC prompts, Windows integrity level | **No.** Depends on the chosen provider and whether it is a sidecar | N/A (local) |
| 12 | Redacted trace and CLI/MCP/CCP/RGD parity | Yes | **No.** Whether Computer Use is reachable through MCP at all is an open upstream product decision |

## What can start now

- **Can start now:** threat model, protocol and fixture proposals as documents, and comments on the upstream design gate. These are documents and add no desktop control.
- **Decided 2026-12-05 ([decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361)):** items 1–3, 5, 7, 8 and 9, and the envelope part of item 4, are independent of the driver choice and do not control a desktop. They may merge dark, default-off and without any provider, only after a code check that no release build can switch them on (server switch, environment variable, stored setting, build flag) and that no action path exists without a driver, a merge with current `dev`, and fresh independent QA (conditions carried over from item 5 of the [earlier decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)).
- **Cannot start in this phase:** item 11 and anything that observes or controls a desktop. The provider-neutral action table, provider trait and fake provider start in phase 04, after this foundation (ADR 0007).

## Acceptance criteria

- [ ] Broker runs as its own supervised least-privilege process; killing the host kills or fences it; no inbound public listener; IPC is private and authenticated.
- [ ] Enrollment grants nothing; a revoked install cannot dispatch; keys never leave OS secure storage.
- [ ] Scoped browser demo through the existing relay and chosen-folder demo on the reference environments.
- [ ] Path, symlink and TOCTOU tests for files; wrong tenant, agent and resource; expired and revoked grant; partition; broker crash; locked desktop; private IPC negative tests.
- [ ] Local stop works offline and prevents further dispatch; no held input is leaked.
- [ ] Redacted trace and the parity table (Gateway, CLI, MCP, CCP/RGD, Dewee client, conversation, docs, traces) filled in or N/A with reasons.
- [ ] Independent review; dark and default-off; no production enablement.

## Risks

- Upstream contracts are not written; client work against a guessed contract would drift. Mitigation: build against proposals labelled as such, and land fixtures only once upstream accepts the shape.
- Two failure taxonomies if desktop gets its own receipt lifecycle. Mitigation: reuse one versioned envelope with a per-kind action table.
