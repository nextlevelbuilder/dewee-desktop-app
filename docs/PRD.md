# Product requirements document

Version 0.10 | Proposed engineering requirements. See [Decision brief](../DECISIONS.md) and [implementation plan](../plans/IMPLEMENTATION.md).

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

G0–G5b and G7 require shared feature evidence on web/PWA and desktop; G6 is independent. One exception: in beta, G5a's official MCP App is evidenced on desktop only, and web/PWA is N/A until #158 closes the egress channels there (see the [mini-app direction](#mini-app-direction-generative-ui); reversible by the owner). Test adaptive layouts and supported mobile Safari/iOS and Chrome/Android, installability, opt-in Web Push and authenticated deep links, public-shell offline behavior, policy-bound drafts, service-worker updates and rollback. Camera, microphone and local files require explicit user/browser grants; native-only operations require a trusted adapter/broker. Browser support is capability-based; no offline privileged effects. Native iOS/Android develops in parallel in nextlevelbuilder/dewee-mobile-app, with independent release gates.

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
| R26 | P3 | Governed Computer Use | B explicit delegated foreground (whole-computer capture plus pointer and keyboard) is the main line since 2026-12-05, macOS and Linux first; A collaborative background is a later refinement; C isolated desktop separately gated; macOS/Windows/Linux capability-based; configurable governance, adaptive resource locking, exclusive global input, separate observe/control, visible takeover/stop; no unattended personal desktop (the one exception is opt-in keep-awake while an agent works under an active grant: it avoids idle sleep and auto-lock and never bypasses a lock). |
| R27 | P3 | Compute governance | Dedicated DevBox worker, aggregate resource admission, disk quotas, generation fencing, lifecycle audit, idle sleep only if no active sessions/runs. |
| R28 | P4 | Enterprise deployment | SaaS and self-hosted/dedicated config parity; signed update, offline/local cache settings, retention, admin controls, recovery exercises. |
| R29 | P4 | Plugin distribution | Signed allowlisted registry and private catalog, version pin, review on scope widening, revoke/disable, no mandatory public marketplace. A signed, reviewed community catalog served by Dewee is in scope (D23, owner, 2026-12-02); using it stays optional per workspace. Published compositions use this catalog, so it is on the beta path for option A of the [mini-app direction](#mini-app-direction-generative-ui). |
| R30 | P4 | Accessibility and i18n | English/Vietnamese, keyboard-only flows, screen reader labels, reduced motion, light/dark/system, zoom and responsive layout. |
| R31 | P4 | Operability | Contract, load, fault, security and real OS tests with evidence, trace parity, supportable error codes and diagnostics. |
| R32 | Later; lanes 2 and 3 P2 (beta) | External runtimes, voice/video, arbitrary custom UI outside MCP Apps | Only ship after explicit demand, interoperability/security tests; no parity claim for unsupported capability. Exception (D23, owner, 2026-12-02): isolated publisher apps from signed, reviewed packages, with development-only hot reload behind a flag, are in scope. Exception (advisor under the owner's authorization, 2026-12-02): generative-UI mini-app lanes 2 and 3 are in scope for beta. Lane 2 is a core catalog of Dewee-owned widgets, and lane 3 is declarative composition JSON that uses only lane-2 widgets and no code. Beta DONE is option A, which pairs them with the lane-4 code widgets already covered by D23 and R44. In beta, lane 3 runs only in personal DMs, and shared rooms open after its security controls pass an independent re-QA (D23 amendment point 5, reversible by the owner). See [mini-app direction](#mini-app-direction-generative-ui). |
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
| R44 | P1 | Native MCP Apps | Standard sandboxed bridge, scoped UI resource, inline and panel, permitted actions, text fallback, revocation and teardown; real official sample and IPC escape tests. Third-party MCP `ui://` apps (advisor under the owner's authorization, 2026-12-02): they run only in lane 4; they are off by default, and a workspace admin enables them per MCP server; they carry an "Unverified" label; they can call only that server's own tools, through the Gateway; pinning or publishing one needs package review. |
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
- **Isolated publisher apps (R32, in part).** Publisher HTML/JS apps and the SDK's local hot reload are in scope. They run only from signed, reviewed packages in an isolated content origin. Hot reload is for development only and sits behind a flag. Other custom UI outside MCP Apps stays under R32 (Later), except the generative-UI lanes 2 and 3 in the [mini-app direction](#mini-app-direction-generative-ui), which the advisor brought into scope under the owner's authorization.

## Mini-app direction: generative UI

Decided on 2026-12-02 (Asia/Saigon) by the advisor, under the owner's authorization, verbatim: "Advisor tự quyết những phần còn lại của thiết kế mini-app rồi chốt luôn" ("The advisor decides the remaining parts of the mini-app design and finalises them"). This is not an owner override like the list above. The points that change earlier owner decisions, including this widening of R32, are listed in the [D23 amendment](../DECISIONS.md#amendment-to-d23-2026-12-02-mini-app-direction), and the owner can reverse each of them. Nothing here is implemented. Every message, field, effect, flag and route name below is a **proposal**.

**Direction.** By default a mini-app is declarative UI that an agent generates: a composition, in JSON, of trusted catalog widgets, with no code. Sandboxed HTML/JS widgets (#133, #134) stay as the escape hatch for UI the catalog cannot express. Both use one host-held model, but in beta a lane-3 surface accepts no lane-4 widget as a reader or writer of its data model (see below).

**Lanes.**

| Lane | What it is | Whose code runs |
| --- | --- | --- |
| 1. Host-owned | Approvals, credentials and trust indicators. No widget can imitate them | Dewee client core |
| 2. Core catalog | Dewee-owned React widgets, versioned and validated against a catalog schema | Dewee |
| 3. Composition | Declarative JSON that places lane-2 widgets only (a flat list of ids with a root). No code | None: data generated by an agent or saved by a person |
| 4. Code widget | Sandboxed HTML/JS in an isolated origin, through the MCP Apps bridge (#133, #134) | A package publisher (reviewed package), or a third-party MCP server's `ui://` app, which is admin-enabled per server, labelled "Unverified" and limited to that server's own tools (R44) |

**One instance, state and action model, held by the host.**
- Each open mini-app is one host-held instance with one data model (JSON addressed by JSON Pointer, updated by snapshot or patch). The A2UI 1.0 `updateDataModel` path-and-value wording follows in a later docs change (gate 4 below).
- Widgets communicate only through that data model: one widget writes a path and another reads it. There is no direct channel between widgets and no free-form event bus.
- Lane-4 widgets join the same model through the bridge and may read or write only the data paths their manifest declares. The bridge is the transport for this model, not a second protocol. **Not for lane-3 surfaces in beta:** a lane-3 surface accepts no lane-4 widget as a reader or writer of its data model (an upstream request, decided 2026-12-02 under the owner's authorization, reversible by the owner). The lane-4 data-model wiring is out of scope for the host bridge design and waits for a separate design.
- The agent edits a composition by patching nodes by id rather than regenerating it. The host validates each patch and returns structured errors so the agent can correct it. Each edit is a revision that can be undone.
- A saved mini-app is its composition, the schema of its data model and its catalog pins, and it can be pinned to the Dock. A template is the same with empty data.

**A closed set of effect kinds (proposal):** `tool.call`, `data.set`, `agent.message`, `nav.open`, `media.play`. (Gate (a) on the upstream Gateway contract fixed them as the catalog functions `toolCall`, `dataSet`, `navOpen` and `mediaPlay`; this text changes in a later docs change; gate 4 below.)
- An effect runs only on a user gesture; the agent cannot fire one by itself.
- Bindings are compiled and checked on the server.
- Each action is checked against the acting user's permissions, intersected with the agent delegation where an agent is involved, the resource ACL, workspace policy and the mini-app's granted tools, as defined for effective authority in [extensions](EXTENSIONS.md). It is rechecked at the side effect and never gains authority.
- Writes are confirmed by the user in trusted UI. Reads do not prompt; writes prompt each time, unless an optional "always allow" grant covers them; destructive or external actions prompt every time.
- The "always allow" grant is held and enforced by the Gateway, never by the client. It never satisfies a shared-room consent, and it never skips a destructive or external prompt.
  - **Lane 3: "always allow this control".** The grant is keyed on `(principal, composition id, binding digest)`. The binding digest covers the tool and its definition digest, the literal arguments, the source paths and scopes, the target path and the visible label.
    - Any change to the control, including an agent's patch, changes the digest, and the user is prompted again.
    - A grant covers a click only when every source value is a literal or the clicker's own input. If any source value was written by the agent or by another member, or is marked `viewer_read`, the click prompts and shows the values.
    - A grant applies only after the version check: an agent write between render and click returns `stale`, never a silent run.
  - **Lane 4 (host bridge).** A grant, if one exists, is keyed on `(principal, install, version digest, tool, schema digest)` (#169 §4.B). The reviewed approval has a different key, `(package, version digest, tool, class, schema digest)`. Because the grant includes the version digest, a package update invalidates it. It can skip only a personal-room write approval. A lane-3 grant never covers a lane-4 app tool.
- Each confirmation is minted by the server, bound to the tool, its definition digest and the exact arguments or content, and is single-use.
- Lane-3 controls are designed in #165 (gate 4 below). Lane-4 controls are in the host bridge design (#169).
- The effect engine audits every effect, including refusals, with bounded, redacted metadata and the same trace correlation as other agent activity.

**The contract is owned by the Gateway**, not only by the client UI package, because agents run on the Gateway and Dewee has several clients and chat channels.
- The Gateway owns the catalog and composition schemas, with versioned catalog ids that a composition pins.
- Each client reports what it can render. A client or channel that cannot render a composition receives its `textFallback`, which every composition must carry, plus a link to open it in Dewee. Unknown widget versions also show the text.
- The message shape follows A2UI for lane 3 and MCP Apps for lane 4. Field names are **not fixed** until the A2UI 1.0 and latest ext-apps specifications are read (gate 1 below). Gate (a) on the upstream Gateway contract recorded the final names on 2026-12-02; this text is updated in a later docs change (gate 4 below).

**Lane-3 trust rules.** Lane 3 has no sandbox, so:
- strings from an agent or a tool are data: no HTML is rendered, and no remote media or link loads by itself;
- the catalog has no widget that can imitate approval or credential UI;
- compositions have size and node-count limits. Their values stay proposals until staging measurements.

**Security rules for every lane.**
- **Ship dark and switches.** Lanes 2 and 3 ship dark behind their own capability flags. Their client capability ids, and one for third-party `ui://` apps, are still to be proposed; none exists today (the current Apps ids are `apps`, `apps-isolated`, `apps-community`, `apps-business` and `apps-host`). A workspace admin has switches for lane 3, lane 4, third-party `ui://` apps per MCP server, publish rights, and revoke per package.
- **Kill switch.** The package review flow (X28) gains a revoked state and a denylist of package digests, and the kill switch wins over every other setting.
  - **Self-hosted deployments with no route to Dewee (R28; deferred to the #165 docs follow-up).** Lane-3 effects stay off while a host's denylist is expired. On a deployment that cannot reach Dewee, the denylist therefore expires and lane-3 effects stay off, unless an operator imports a signed denylist. The import path is not described yet. The list would be verified with the catalog key under purpose `denylist`, with the same sequence and expiry rules.
- **Output to chat is data.** App or composition output posted to chat, including through `agent.message`, triggers no mention, no agent run and no fan-out, and loads no remote image or link.
- **Server rechecks.** Authority is rechecked on the server at ack, result and resume, and idempotency keys are scoped.
- **Media.** All media, including small inline media, goes through the attachment pipeline. The server checks authority for any attachment an agent supplies.
- **Network.** A lane-4 frame's content policy blocks fetches, but it does not guarantee that the frame has no network. Until #158 closes them, these channels still reach hosts the view chooses:
  - WebRTC (STUN over UDP and TURN over TCP);
  - preconnect and DNS prefetch;
  - navigations the policy blocks: in the #158 tests, self-navigation, a meta refresh and a nested `<iframe src>` each opened a connection, while `top.location` and `parent.location` did not;
  - DNS lookups for hostname targets, which are inferred, since only IP targets were tested.

  Remaining rules:
  - **Desktop fix.** On Windows, lane-4 views run only in a separate view window with its own WebView2 environment behind a deny-all egress proxy, with WebRTC limited to that proxy, and each view mounts only after a check that the environment is isolated (#158; `contracts/app-view/README.md`). The proxy allows no origin today; allowing the origins the manifest declares and the server checks is not built yet (see the declared-domain policy in [MCP host](MCP.md)). The real-WebView2 escape test (`tests/e2e/desktop-escape`) checks each channel above from the view and the proxy. macOS and Linux have no such window and keep views off.
  - **Where bridge data reaches.** In beta, bridge data reaches lane-4 views only on desktop engines where #158 has closed these channels: WebView2 with the dedicated environment first. macOS and Linux desktops get none until an equivalent control passes the same checks.
  - **Web/PWA.** No engine control exists on web/PWA. There, a reviewed package gets only the #133 baseline (handshake, host context, size, ping and teardown) and no app data, including tool input and results. Untrusted lane-4 views stay off. This is decided in the host bridge design §1.1 (#169) and in point 6 of the D23 amendment, on 2026-12-02 under the owner's authorization, and is reversible by the owner.
- **Shared rooms.** The agent never reads an app's private data in a shared room on its own. The owner chose option (a) on 2026-12-02 ([#151 comment](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/151#issuecomment-7333805580)): the requester consents before each agent read of app data. The extended consents in the D23 amendment keep the same server-checked, single-use binding.
- **Personal DM.** A room whose only human member is the requester, with the agent as the other party, where the agent, the room and the app all belong to the same workspace. The Gateway decides this, never the client. A cross-workspace DM is never personal. The term means this wherever the mini-app direction uses it, including lane 3's beta scope.
- **No server code.** Community packages run no code on the server in v1.

**Catalog, gallery and review.**
- A **published** composition is a package type listed in the same reviewed catalog that D23 describes, reviewed under the existing reviewer roles (D23 answer 3). It is signed with a composition-purpose key, never the catalog key (signing keys below). Review focuses on effects, tool permissions, declared egress and data paths. Complaints go through issues, and there is no review SLA in beta.
- A composition used only inside a room or workspace, and never published, needs no review: it has no code, and every effect passes policy and the user's own checks.
- The community gallery (#117) lists published compositions alongside packages. This puts the R29 catalog on the beta path for option A.
- **Signing keys** (U2 on the upstream Gateway contract; decided 2026-12-02 under the owner's authorization, reversible by the owner):
  - the core catalog is verified with Dewee's catalog key;
  - a self-hosted Gateway signs the compositions it publishes with its own deployment key; that signature never verifies on another deployment, and a deployment key can never sign catalog content;
  - on Dewee's hosted deployment, community compositions are signed with a separate Dewee composition-publishing key;
  - every signature carries a `purpose` field (`catalog`, `composition` or `denylist`), and a key is accepted only for its own purpose, so a composition signature never verifies as a catalog. The denylist is signed with the catalog key under purpose `denylist`.

  The mechanism is a proposal in #165 (gate 4 below).

**Beta DONE (option A, P2):**
- lane 3 with a minimal core catalog (text, table, chart, form, list, media and button), in personal DMs only (point 5 of the D23 amendment);
- lane 4, the sandboxed code widgets of #133 and #134, with bridge data only on desktop engines where #158 has closed the egress channels (WebView2 first). On web/PWA, a reviewed package gets only the #133 baseline, and third-party `ui://` views stay off;
- a community gallery of published compositions.

Lanes 2 and 3 build on R43 (MCP forms), R44 (MCP Apps), R45 (MCP Tasks), inbox cards and the setup Concierge's structured cards, which become the first core-catalog widgets.

**Further decided details** (one line each; the field-level design waits on the gates):
- **Data sources:** `snapshot` (the default), `query` (re-run with the viewer's own permissions) and `live` (Dewee resources only).
- **State scopes:** each key is shared, personal (the default) or ephemeral. The Gateway orders shared writes by revision; there is no CRDT in v1.
- **Ownership and editing:** a composition belongs to its room; the requester and room admins edit the shared copy, and others save their own copy. A saved mini-app belongs to the person who saved it; once published to the workspace, it is managed by workspace admins.
- **Retention:** stored compositions and data follow the room's retention, deletion and cell.
- **Rendering:** React only, for web and desktop WebViews. No official A2UI renderer is used, only its shape. Mini-apps do not run in external hosts in v1.
- **Catalog quality:** the catalog stays small, with bounded validate-and-repair attempts and evaluations in CI.
- **Media:** the first media slice is images only, and every media post shows a preview (host bridge, #151; decided on 2026-12-02 under the owner's authorization, and reversible by the owner).

**Pre-build gates.** No implementation issue is opened for this direction, and no build lane is assigned, until all of these close. That covers lanes 2 and 3, the lane-4 data-model wiring and the host bridge (#151). Third-party `ui://` apps follow the narrower rule after the list.
1. The A2UI 1.0 and latest ext-apps specifications are read, and field names are fixed from them.
2. #158 is resolved. Its scope is wider than its title. Each egress channel from mini-app views is either closed, or accepted by an explicit owner decision with a bounded policy, as #158 requires. The channels are:
   - WebRTC (STUN over UDP and TURN over TCP);
   - preconnect and DNS prefetch;
   - navigations the content policy blocks;
   - DNS lookups for hostname targets.
3. The two upstream facts on the upstream Gateway contract are verified and recorded there: whether mention routing applies to messages that do not come from a user, and who sees the agent's tool-call events.
4. Independent security QA of lane 3. **Closed for personal-DM beta** (six rounds of independent QA, design merged in #165); shared rooms need a separate independent re-QA.
5. An independent QA re-read of the host bridge design (`plans/reports/261202-0950-design-mini-app-host-bridge.md`). **Closed on 2026-12-02**: revision `b71cd7c` was approved with no blockers, and the note with its follow-ups is merged into dev as `29dd3d9` (#169). The bridge stays on hold until the other gates close.

Third-party `ui://` apps, including official MCP App samples, wait only on the gates that apply to them: the ext-apps part of gate 1 (the ext-apps specification read), gate 2 (#158, every egress channel listed in gate 2) and gate 5 (the bridge re-read). They do not wait on the lane-3 security QA or the other gates. R44's official sample and the MVP alpha MCP gate (G5a in the [MVP roadmap](../plans/MVP.md)) therefore wait on those three gates, because #158 allows no third-party or untrusted view to render until it is resolved.

**G5a evidence on web/PWA** (decided by the coordinator on 2026-12-02 under the owner's mini-app delegation, reversible by the owner; point 7 of the D23 amendment). In beta, the evidence for G5a's official MCP App is desktop-only. Web/PWA evidence for that sample is N/A, because third-party `ui://` views, which include official MCP App samples, stay off on web/PWA until #158 closes the egress channels there. The rest of G5a keeps its web/PWA evidence.

## Proposed acceptance targets

p95 durable message ACK <=300 ms and room delivery <=500 ms in the same test region; 1,000 concurrent clients/cell alpha, 10,000 beta subject to benchmark; no loss of acknowledged messages in defined recovery tests; zero unauthorized delivery/side effect in negative suites; local emergency stop p95 <=250 ms for prevention of further input (cannot undo committed actions). Startup p95 <=4 s and total idle memory p95 <=350 MB measured on reference machines. GA availability target 99.9%, define service boundary and RPO/RTO in infrastructure spec. No target is measured yet.

## Owner-approved interaction and Live Workspace expansion

[D25–D27 / C-D3-E3 design](MULTIMODAL-LIVE-WORKSPACE.md) adds typed @ / # $, multimodal assets, spoken interaction, camera/screen, group live sessions, interpretation, adaptive agent roles and E3 review/knowledge lifecycle. #122/#121/#213/#214 own client delta under #212. This extends target scope without changing D23 mini-app lane gates, G7 or production readiness. Native mobile separately implements shared schemas.
## Post-MVP adaptive intelligence outcomes

[Design](ADAPTIVE-INTELLIGENCE.md) and #342: protected composer and semantic reading continuity, optional 0–3 contextual suggestions, intelligent approved widget selection, eligible execution profiles, safe remote and local-node execution, verified results and privacy-aware learning. Existing MVP scope and ownership unchanged; no claims of implementation.
