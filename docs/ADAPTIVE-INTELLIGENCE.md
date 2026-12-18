# Desktop/Web Adaptive Intelligence and Effortless Harness

Status: owner-approved B+B direction, 2026-12-08. Post-MVP independent capability gates; implementation and activation proposed. [Epic #342](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/342) · [Gateway #3906](https://github.com/nextlevelbuilder/dewee/issues/3906) · [ADR 0015](adr/0015-adaptive-intelligence.md). Shared React/Tauri/PWA UI; native Swift/Kotlin shares contracts, not React code. Preserve D23 and ADR 0014 trust lanes, G7 and mobile release independence. No competing renderer/composer, decision engine, authorization, task store or device broker.

## Goal-first experience

One conversation and durable task, whatever client/channel initiates work. Dewee chooses eligible context, tools, model and runtime with safe defaults; report meaningful progress, verified result and actionable exceptions. Do not require provider/runtime/skill setup to perform ordinary work. Optional advanced settings expose effective profile, budget, processor/data consent, opt-out, decision provenance and reset; explicit user pins within authority win. Auto/Balanced, Economy, Quality, Off are proposed presets, not new policy authorities. No optional inference blocks typing, navigation or sending. Device local capabilities negotiated, no cloud data sent without consent; fallback never silently changes account, resource, processor, authorization or local/cloud boundary.

## V1: cognitive continuity and protected composer

Existing #328/#329/#330/#331/#336 own timeline, rich composer and collaboration; #122 owns typed @ / # $ references, #213 media. Extend in those lanes; #343 owns suggestions only. Current audited baseline b79bbe9 has basic prepend/stream anchoring, scoped in-memory drafts and IME handling; this is not evidence for the expanded invariants.

- Reading anchor: stable message/block ID + offset, verified server/account/workspace/conversation/view key, follow-bottom vs reading-history; preserve position through prepend, streamed block changes, media/widget height changes, virtualized recycling, navigation/back, resize/split view/inspector, reconnect. Restore nearest surviving authorized anchor when deleted; no automatic jump or focus steal. Keep separate panel/thread reading anchors.
- Complete draft envelope: text, attachments/handles, selected typed references, caret/selection, composition state and revision. Scope by verified identity/conversation, respect OS/Vietnamese IME, undo, clipboard and deliberate edits. Draft -> durable authorized outbox atomically before clearing, distinguish pending/ACK/unknown, reconcile before retry. A late response never overwrites newer input; no unintended send; purge revoked/sign-out scope. Use existing storage policy; no plaintext sensitive persistence or unapproved cross-device sync.
- Suggestions: local deterministic templates/authorized recent outcomes and typed actions, optional bounded tiny model, Gateway rerank #3907 only with consent. Candidate dedup/filter/score/NONE; display 0–3 diverse useful suggestions. No per-keystroke network or unsent draft egress by default. Bind verified conversation/task/context/draft revision, locale, TTL and policy; cancel/coalesce, discard stale results. Tap stages editable intent, does not execute or overwrite current draft, caret, selection, attachments or IME. Fixed/reserved space; never shift reading anchor. Offline/timeout/opt-out -> local suggestions or none. Screen reader, keyboard, touch, VI/EN. Proposed cached <50ms, rerank p95 <350ms, background <800ms, validate with real workloads. No hidden blocking.

```mermaid
flowchart TD
  C[Committed authorized context] --> L[Local candidates]
  C --> M[Optional bounded candidate generator]
  L --> P[Dedup and scope filter]
  M --> P
  P --> R[Optional Gateway rerank or NONE]
  R --> S[0 to 3 stable suggestions]
  P -->|Offline timeout opt-out| S
  S --> T[Explicit tap stages draft]
  T --> O[User sends through canonical outbox]
```

## V2/V4/V6: intelligence without extra configuration

Gateway owns model/skill/tool/context selection, cache-affine execution profiles, structured handoffs and receipts. Client presents effective profile and safe override/fallback reasons in progressive disclosure, no provider keys or local route authority. One task, current scope and durable results across lanes; no client concatenating lane summaries. Widget selection #3909 chooses approved catalog IDs based on structured result/goal/host capabilities. Reuse ADR 0014 and #175/#176/#177, #120/#121/#151, signed catalog and typed actions; declarative default, text fallback, stable IDs, no surprise reflow. No new runtime or manifest, no widening personal-DM lane-3/per-host lane-4 isolation. Trusted auth/approval/stop remain outside generated UI.

## V3/V5: desktop execution node

```mermaid
flowchart TD
  U[Verified user from any channel] --> G[Gateway task and current authority]
  G --> D[Enrolled opt-in desktop node]
  D --> B[Trusted device broker]
  D --> A[Supported local runtime adapter]
  B --> V[Current observation action and verified result]
  A --> V
  V --> G
```

#344 owns one supported local runtime adapter spike, upstream #3910/#3908; #12/#16/#18 own Device Broker and native providers, #9/#11 existing DevBox. Reuse browser relay and AgentKit/ACP interfaces where measured feasible, not a competing browser or generic shell. Read-only discover installed runtime version/capabilities/auth state/quotas without secrets, explicit enrollment/target scope, separate credential trust domain, OS secure storage, process/folder/worktree isolation. Optional supervised headless node independent of chat window; no unapproved auto-start, unattended personal control or subscription entitlement sharing. CLI/desktop commands use canonical typed contract, not separate privileged transport. Gateway-managed decision first; device-managed/local inference require separate processor/data consent and conformance. Current broker grant/lease, consent, native stop (including offline) and target-bound candidate generation enforced before effect. Unknown outcome reconciles, same-profile native resume else approved checkpoint; no whole-task replay or silent runtime/account/cloud fallback. Mobile/web remote control only, no mobile autonomous runtime. Preserve physical OS/provider and security gates.

## V0/V7: evidence and rollout

One shared versioned capability/receipt schema, native UI differences only. Trace links to authorized task/outcome, all-attempt usage/cost/cache/fallback and safe provenance; never raw draft, screenshot, audio, credential or customer data in product telemetry. Workspace diagnostics and mandatory audit separate from opt-in product telemetry, local export scrubbed, no self-changing authority. Off/replay/consented shadow/canary/active/qualified default per consumer and effective target; opt-out/kill/revoke wins, bounded fallback. Same consent and target on fallback. Every slice: baseline fixed/deterministic vs candidate/decision variants where relevant, real user task, verified result, p50/p95 total time/cost, quality/rework, UI/IME/accessibility/jank, no draft loss/scroll displacement or unauthorized effect in declared fault model. Exact build/host/provider/revision and independent review; no release claims from mock. V1 local-only UX can proceed independently; V4 after approved catalog, V5 one target spike, V6 after upstream cost evidence. G7/MVP unchanged. Stop if net outcome or reliability/security fails. Parity Gateway/API/CLI/MCP/CCP/RGD/ACP and clients/channel; local presentation/capture N/A with rationale. No activation or release from this design.
