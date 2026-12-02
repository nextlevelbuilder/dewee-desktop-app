# Product requirements document

Version 0.9 | Proposed engineering requirements. See [Decision brief](../DECISIONS.md) and [implementation plan](../plans/IMPLEMENTATION.md).

## Problem, audience and success

Teams coordinate in chat, then switch to agent consoles, approval screens, Git tools and execution environments. Work context fragments; people cannot find the right session or understand what changed. Dewee client gives them a unified collaboration surface over Dewee, not a new system of record for everything.

Personas: employee (communicate and complete tasks without technical setup), manager (decide and review outcomes), engineer (control remote coding agents), workspace administrator (govern access, budgets, retention), extension developer (contribute capabilities without forking). North star: weekly completed human+agent tasks accepted by an authorized reviewer. Measure onboarding success, time to first result, task completion, approvals resolved, recovery success, and cost per accepted task. Avoid storing raw private text in analytics by default.

## Core journeys

1. Open Dewee Chat (web/PWA) or install signed Dewee Desktop with no prior Dewee account, sign up/sign in through first-party Dewee SSO, return to the initiating client, create or join workspace, resume native Setup Concierge, reach first useful conversation/room. Existing users resume or switch. Disconnect, draft and reconnect without duplicates.
2. Mention a Dewee agent, see who accepted the task, follow structured activity, answer a question or approve a bounded action, see verified result and task link; close the app and later resume observation.
3. From a task card choose an authorized DevBox, wake explicitly, select runtime and session mode, open right sidebar, detach/reconnect, share chosen diff or artifact, cancel/terminate or release control. Raw terminal stays private by default.
4. Request access to a specific local folder, browser origin or application; approve from trusted native UI, see active session and indicator, pause/take over/revoke locally. No action without current user/agent/resource policy.
5. Admin enables an approved extension bundle, reviews permission changes, pins version, disables/uninstalls, inspects audit. Users choose permitted UI modules without gaining privileges.

## Cross-platform release requirements

G0–G5b and G7 require shared feature evidence on web/PWA and desktop; G6 is independent. Test adaptive layouts and supported mobile Safari/iOS and Chrome/Android, installability, opt-in Web Push and authenticated deep links, public-shell offline behavior, policy-bound drafts, service-worker updates and rollback. Camera, microphone and local files require explicit user/browser grants; native-only operations require a trusted adapter/broker. Browser support is capability-based; no offline privileged effects. Native iOS/Android develops in parallel in nextlevelbuilder/dewee-mobile-app, with independent release gates.

## Requirements and acceptance criteria

P0 = foundation, P1 = collaboration alpha, P2 = agent/workbench beta, P3 = device and scale beta, P4 = GA. All are planned, not implemented.

| ID | Priority | Requirement | Acceptance |
| --- | --- | --- | --- |
| R01 | P0 | First-party login and workspace connection | Web BFF session with Secure/HttpOnly cookies and CSRF/origin checks; desktop system-browser PKCE and separate native audience. Exact server validation, no long-lived token in renderer, sign-out purges scoped cache and closes connections; cross-host continuity. |
| R02 | P0 | Universal shell | Web/PWA at chat.dewee.sh and packaged macOS, Windows, Linux clients; shared UI/core, adaptive layout and platform adapters; keyboard, theme, accessibility and signed local asset tests. |
| R03 | P0 | Extension kernel | Official module plus example declarative extension use same registry; duplicate IDs refused; disable cancels subscriptions and actions. |
| R04 | P1 | Workspace switching | Cell routing server-owned; stale response and previous-tenant state never appear after switching. |
| R05 | P1 | Rooms and membership | Public-to-workspace and private rooms, invite/leave, human and agent membership; revoked member cannot read new events/history. |
| R06 | P1 | DMs | Human-human and human-agent; exact participants, no accidental room publication. |
| R07 | P1 | Messaging | Send/edit/delete with server sequence, idempotent client ID and optimistic UI; crash/retry yields one logical message. |
| R08 | P1 | Threads and reactions | Reply, react/unreact and unread cursor with ACL; event replay reconciles edits/deletes. |
| R09 | P1 | Presence and notifications | Presence expires, mentions and actionable notifications deduped; quiet hours/preferences; private content hidden from OS notification by default. |
| R10 | P1 | Sync and offline | Cursor gap triggers bounded replay/snapshot; drafts survive restart; queued sends explicitly shown; offline data policy and purge. |
| R11 | P1 | Search | ACL-filtered results and snippets; deletion/ACL change prevents results even if index stale; no unrestricted semantic indexing. |
| R12 | P1 | Attachments | Direct upload, pending/scanning/ready states; no download before clean/authorized; quota and orphan cleanup. |
| R13 | P1 | Extension management | View package, publisher, version, permissions and compatible targets; install/disable/rollback; failed activation keeps previous healthy version. |
| R14 | P2 | Agent roster/routing | Explicit mentions and policy-driven routing; no agent answers every message by default; human chat independent of AI outage. |
| R15 | P2 | Tasks and handoff | Link existing Dewee task, assign authorized human/agent, show status/results; do not duplicate task source of truth. |
| R16 | P2 | Approvals and inbox | Show exact action, scope, expiry; current authority rechecked at execution, one logical decision; private outcomes not broadcast. |
| R17 | P2 | Run explorer | Structured tool/activity events, final response, stop/resume when supported; redacted trace links; no private reasoning or secrets exposed. |
| R18 | P2 | Knowledge and decisions | Link approved resources; server checks room membership AND resource ACL; no copied vault secrets. |
| R19 | P2 | DevBox lifecycle | Capability discovery; list/wake/sleep/stop under policy; async operation progress; missing backend explained without fallback. |
| R20 | P2 | Right-sidebar Workbench | Resize/collapse/maximize, session tabs, context link to task/room; close sidebar detaches, does not silently stop job. |
| R21 | P2 | Remote TUI/shell | PTY, resize, Ctrl-C, bounded output and reconnect; no host exec; exclusive input; raw transcript not published. |
| R22 | P2 | Structured coding chat | ACP or vendor adapter, deltas, tools, cancel, permission requests; unsupported resume/mode switch disabled; no ANSI scraping. |
| R23 | P2 | Workbench artifacts | Authorized diff/file/preview links, explicit share of result back to room; no auto-sharing credentials or logs. |
| R24 | P3 | Device enrollment | Per-install key and identity, enroll grants nothing; list/revoke devices; fail closed when offline for control. |
| R25 | P3 | Browser/file capability | Scope origin/folder/actions, expiry and current agent; prevent traversal/symlink escapes; no silent target fallback. |
| R26 | P3 | Governed Computer Use | A collaborative background-first, B explicit delegated foreground, C isolated desktop separately gated; macOS/Windows/Linux capability-based; configurable governance, adaptive resource locking, exclusive global input, separate observe/control, visible takeover/stop; no unattended personal desktop. |
| R27 | P3 | Compute governance | Dedicated DevBox worker, aggregate resource admission, disk quotas, generation fencing, lifecycle audit, idle sleep only if no active sessions/runs. |
| R28 | P4 | Enterprise deployment | SaaS and self-hosted/dedicated config parity; signed update, offline/local cache settings, retention, admin controls, recovery exercises. |
| R29 | P4 | Plugin distribution | Signed allowlisted registry and private catalog, version pin, review on scope widening, revoke/disable, no mandatory public marketplace. A signed, reviewed community catalog served by Dewee is in scope (D23, owner, 2026-12-02); using it stays optional per workspace. |
| R30 | P4 | Accessibility and i18n | English/Vietnamese, keyboard-only flows, screen reader labels, reduced motion, light/dark/system, zoom and responsive layout. |
| R31 | P4 | Operability | Contract, load, fault, security and real OS tests with evidence, trace parity, supportable error codes and diagnostics. |
| R32 | Later | External runtimes, voice/video, arbitrary custom UI outside MCP Apps | Only ship after explicit demand, interoperability/security tests; no parity claim for unsupported capability. Exception (D23, owner, 2026-12-02): isolated publisher apps from signed, reviewed packages, with development-only hot reload behind a flag, are in scope. |
| R33 | P1 | First-time shared onboarding | First-party Dewee SSO returns to initiating web/PWA or desktop client; distinct web and desktop session credentials, same authoritative account and setup plan, no dashboard detour, duplicate accounts or generic SSO bearer. |
| R34 | P1 | Workspace create/join | Explicit entitlement/region/confirmation, verified invite, idempotent provisioning, resume and switch; no redundant workspace. |
| R35 | P1 | Guided Dewee setup in Dewee client | Reuse server-owned Concierge/structured cards, provider verification, Super Agent handoff; owner/member/managed role split; secret-free recovery. |
| R36 | P1 | Friendly recovery and first value | New, existing, invited, multiple workspace, offline/expired, no provider, interrupted and self-host capability scenarios; no repeated completed steps; permitted human chat independent of AI readiness only under canonical policy. |
| R37 | P1 | Federation runway | Issuer-qualified principal, resource ownership, room authority and policy epoch in contracts; external collaboration off by default. |
| R38 | Later | Shared rooms and cross-workspace DMs | Bilateral approval, exact participants, owner ordering, explicit invitation/history policy/block/revoke; no full tenant membership. |
| R39 | Later | Shared resources and agents | Explicit scoped owner grant, remote execution in owner workspace, provenance/ACL/budgets, no credential or transitive sharing. |
| R40 | Later | Cross-workspace governance | Both policies intersect, retention/residency/DLP/export/legal hold, auditable consent and conflict denial; disclose recipient copies. |
| R41 | Later | Cross-cell / independent deployment collaboration | Authenticated relay, authoritative commit ACK, dedup/recovery/partition fail-closed, key rotation, independent security tests. |
| R42 | P1 | Native MCP core | Modern stateless discovery and invocation, tools/resources/prompts, schema validation, auth and legacy negotiation; supported peers tested, no silent fallback or unsupported advertised capability. |
| R43 | P1 | Native MCP forms/MRTR | Schema-driven form, accept/decline/cancel, secure URL handoff, durable resume and requester privacy; no forged consent. |
| R44 | P1 | Native MCP Apps | Standard sandboxed bridge, scoped UI resource, inline and panel, permitted actions, text fallback, revocation and teardown; real official sample and IPC escape tests. |
| R45 | P2 | Native MCP Tasks | Durable external handle linked to Dewee tasks, poll/update/cancel per spec, pending inputs, resume after disconnect and verified result; no duplicate effect or false cancel. |
| R46 | P1 | Portable plugin import/export | Agent Plugins 1.0.0 and Claude/ChatGPT/Codex adapters, provenance, component-level compatibility and scope report, fresh auth, no automatic hooks or proprietary credentials. |
| R47 | P2 | OpenAI extension compatibility | Sidebar/panel/settings/onboarding, composer mentions, display/deep links, file and form extensions, message/context bridge with safe draft and permission semantics; unsupported features explicit. |
| R48 | P4 | MCP auth and interoperability matrix | Stable applicable official authorization extensions, pinned versioned contract/real integration tests across clients and surfaces; capability registry, security gates. |
| R49 | Experimental | Beta/draft MCP extension support | Skills/Events per pinned revision, file transfer experiment behind flags; do not claim draft stable or advertise unimplemented delivery modes. |

See [MCP host](MCP.md), [plugin compatibility](PLUGIN-COMPATIBILITY.md) and [Clarkcant research](CLARKCANT-RESEARCH.md). R42–R48 are release requirements; R49 is independently staged.

See [native onboarding](ONBOARDING.md) and [federation](FEDERATION.md). R38–R41 require separate pilot/release decisions, not first GA blockers.

## Initial delivery gates

The [MVP roadmap](../plans/MVP.md) supersedes the original all-at-once alpha ordering. Existing-workspace real chat is the first useful preview, followed by native signup/create/join, two-human room, agent work, and verified MCP Form/App/Task plus portable plugin. Private DevBox TUI is independently gated; Computer Use, full vendor/enterprise conformance and federation follow separate releases. All R01–R49 remain product commitments, not claims of initial MVP completeness.

## Scope and non-goals

Alpha: first-time native Dewee SSO/signup, create/join/setup, rooms/DMs, threads, realtime sync, basic attachments, extension registry, native MCP core/forms/Apps and portable plugin import, real Dewee integration and federation contract runway. Beta adds agent work and remote DevBox TUI then structured chat; Computer Use is independently flagged. GA requires enterprise reliability and secure distribution. Do not rebuild Slack calls, Notion docs, CRM, IDE, agent runtime, or cross-region active-active replication. Do not promise all native Computer Use actions on every OS. Web/PWA and desktop ship together through G0–G7; capability-aware feature parity, not parity of OS-specific actions. Native mobile follows its own progressive roadmap; no mobile dependency on G7. Cross-workspace live collaboration remains separately gated.

**Non-goals overridden by the owner on 2026-12-02** ([D23](../DECISIONS.md#owner-decision-d23-keep-every-designed-feature)):

- **"No marketplace backend".** This non-goal is removed. The designed community mini-app catalog is in scope: tabs, install counts, ratings, featured apps, suggestions, "Submit to community" and the official review pipeline. The catalog and its review pipeline are a signed, reviewed Dewee service that the client consumes. This repository does not host a second marketplace.
- **"Do not rebuild … Notion docs, CRM", for official business mini-apps only.** The official stock, orders, calendar, notes and kanban board mini-apps, the Home calendar card and refund from a widget are in scope. They are extension packages. Stock and orders read Google Sheets and the calendar reads Google Calendar, from sources the workspace has connected and authorized. Notes are backed by Dewee knowledge documents and the board by workspace tasks. Each shows an empty or connect state when no source exists. A refund is a typed Dewee approval bound to that action and rechecked when it executes. These apps do not rebuild Notion docs or a CRM; the rest of that non-goal stands.
- **Isolated publisher apps (R32, in part).** Publisher HTML/JS apps and the SDK's local hot reload are in scope. They run only from signed, reviewed packages in an isolated content origin. Hot reload is for development only and sits behind a flag. Other custom UI outside MCP Apps stays under R32 (Later).

## Proposed acceptance targets

p95 durable message ACK <=300 ms and room delivery <=500 ms in the same test region; 1,000 concurrent clients/cell alpha, 10,000 beta subject to benchmark; no loss of acknowledged messages in defined recovery tests; zero unauthorized delivery/side effect in negative suites; local emergency stop p95 <=250 ms for prevention of further input (cannot undo committed actions). Startup p95 <=4 s and total idle memory p95 <=350 MB measured on reference machines. GA availability target 99.9%, define service boundary and RPO/RTO in infrastructure spec. No target is measured yet.
