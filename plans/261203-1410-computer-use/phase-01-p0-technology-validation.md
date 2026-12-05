---
phase: 1
title: "P0 technology validation and owner go/no-go"
issue: 15
status: completed
---

# Phase 01: P0 technology validation (#15)

## Context

[#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15) compares pinned candidates for the desktop provider behind the Device Broker and ends in an owner go/no-go recorded in D11 and ADR 0007. It implements no feature and approves no dependency. Design: [Computer Use](../../docs/COMPUTER-USE.md#evidence-alternatives-and-stop-criteria).

## Exit gate

The owner explicitly accepts or rejects the recommendation in D11 / ADR 0007, after an independent security review of the comparative report. Until then ADR 0007 stays **Proposed** for provider selection and nothing is bundled.

Met on 2026-12-05 in delegated form: the coordinator accepted the recommendation under the owner's delegation, narrowed ([decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)). The owner can veto it, and landing any desktop-control code still needs the owner's confirmation.

## Dependencies

| Dependency | State (2026-12-03) |
| --- | --- |
| Owner prioritisation | Met, recorded on #12 |
| Physical Windows machine | Available (the lead's machine; fixture windows only) |
| Physical macOS machine | **BLOCKED by hardware** |
| Physical Linux GNOME Wayland and KDE Wayland machines | **BLOCKED by hardware** |
| GitHub macOS and Ubuntu runners | Optional, VM/CI evidence only |
| Upstream contracts | None needed for P0; the provider sits behind the broker's typed protocol |
| Independent security reviewer | Required; not the implementing session |

## Candidates

- Cua Driver, pinned to a commit (preferred for evidence, not approved).
- Native OS APIs: macOS AXUIElement, ScreenCaptureKit and CGEvent; Windows UI Automation, PostMessage, SendInput (foreground only) and Windows Graphics Capture; Linux AT-SPI, Wayland portals (RemoteDesktop, ScreenCast) and libei.
- computer-use-rs, or a verified Rust equivalent if the name does not resolve to one credible project.
- DeepSeek Harness, as an architectural reference for lifecycle and kill path only, not a runtime.

For each: real repo and pinned commit, licence and transitive licences from the lockfile, private API use, IPC isolation, packaging and signing (TCC and notarization on macOS, UIPI on Windows), Wayland behaviour, lifecycle and kill path. Every claim is marked verified or unverified.

## Spike rules

- Spike code lives outside the app workspace, on an unmerged spike branch. No driver enters `apps/desktop` dependencies; nothing from the spike merges to `dev`.
- Prove the kill path first: supervisor kill, cooperative stop, and supervisor death taking its children with it.
- Drive only fixture windows the spike launched itself. No global input, clipboard or foreground steal against the user's apps; foreground window, cursor and clipboard sequence are recorded around every action as the out-of-scope check.
- Fetched code is untrusted: pin the commit, build it in its own empty directory, run heavy builds one at a time through `ak host gate --`.

## Acceptance criteria

- [x] Pinned comparative report in `plans/reports/` with measured and desk-research results kept apart, sample sizes and confidence intervals, and the weighted score (security 25%, background 20%, reliability 20%, concurrency 15%, cross-platform 10%, maintenance 5%, performance 5%) applied only after the hard gates.
- [x] Measured on physical Windows where possible: primitive success, simple workflow success, observe p95, stop p95 (time until no further dispatch, separate from process exit), CPU and RAM, Unicode and Vietnamese text, out-of-scope effects. Model tokens and cost are reported as not measured if no model is in the loop.
- [x] Proposed targets compared honestly: >=99% primitive, >=95% simple workflow, observe p95 <=500 ms under a declared workload, local stop p95 <=250 ms, zero out-of-scope effects, duplicate effects and leaks in negative tests. With zero failures, the lower bound of a two-sided 95% Wilson interval reaches 99% only from n=381, and 95% only from n=73; smaller samples are reported with their interval, not as meeting the target.
- [x] macOS and Linux recorded as BLOCKED by hardware; any runner results labelled VM/CI.
- [x] ADR 0007 and D11 updated as **Proposed** with a per-OS go/no-go recommendation, in a separate draft docs PR labelled for owner decision.
- [x] Independent security review of the report recorded on #15 ([review](../reports/261203-1530-code-reviewer-computer-use-p0-security-review.md); fixes in the revised report).
- [x] Owner decision recorded in D11 / ADR 0007: accepted by the coordinator under the owner's delegation (2026-12-05), narrowed ([decision on #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)).

## What can start before owner acceptance

All of P0 except the decision itself. P0 produces documents and spike evidence; it does not add a dependency or feature code to `dev`.

## Risks

- Hardware block on macOS and Linux leaves two of three required platforms without physical evidence. Mitigation: per-OS recommendation; the owner decides whether a partial decision is useful.
- Spike on the lead's live desktop. Mitigation: own fixture windows, scope guard on process id before every action, no global input, kill path proven first.
- Desk research ages quickly. Mitigation: every claim pinned to a commit and date.
