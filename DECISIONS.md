# Dewee client decision brief

Version 0.11 | 2026-12-02 | Design baseline, not release approval.

## Executive decision

Build a public, greenfield Dewee collaboration client in nextlevelbuilder/dewee-desktop-app: Dewee Desktop and Dewee Chat (chat.dewee.sh, mobile-first PWA). Shared application core, simultaneous delivery, capability-based parity; native iOS/Android develops in parallel in [dewee-mobile-app](https://github.com/nextlevelbuilder/dewee-mobile-app) with independent release gates. Optimize completed and accepted team work, not message volume or number of agents. Do not fork Buzz, OpenAgents, agentes.chat or a previous desktop application. Study their solutions but implement original code against public contracts. Dewee remains the sole authority for identity, organization, permissions, shared tasks, agent execution and data. Dewee client adds the user experience, safe device execution and extensibility.

### Tóm tắt quyết định

Dewee Desktop và Dewee Chat (chat.dewee.sh) là ứng dụng mã nguồn mở đa nền tảng của Dewee, nơi con người và AI agents cùng làm việc. Dùng chung React/TypeScript, Vite, application core; web/PWA qua BFF, desktop qua Tauri 2/Rust (spike); không nhúng Gateway riêng. Thiết kế plugin-first từ foundation, giữ security kernel không thể bị extension ghi đè. Realtime messaging, durable jobs, media và DevBox terminal là các luồng độc lập. DevBox Workbench mở ở right sidebar, có TUI và Chat UI. Compute, phân quyền và dữ liệu chia sẻ thuộc Dewee. Bắt đầu nhỏ, đo tải thực tế rồi mở rộng theo cell; không xây toàn bộ marketplace hay hạ tầng phân tán ngay từ alpha.

## Decision register

Status: **Baseline** means use for planning; **Spike** means preferred, not locked until acceptance evidence; **Deferred** means not in initial release; **Owner** means an explicit decision is still required.

| ID | Status | Decision | Alternative / rationale / revisit |
| --- | --- | --- | --- |
| D01 | Baseline | Greenfield Apache-2.0 client, public repo | No source copy from noncommercial/copy-left systems without separate clearance. Permissive license with patent grant; owner may review license before external contributions. |
| D02 | Baseline | Dewee authoritative backend; native collaboration is a Dewee module with adapter to existing Team Room coordinator | No duplicate backend, auth, or agent runtime; avoid breaking external group/mailbox semantics. |
| D03 | Baseline / Spike | Shared React/TS/Vite/pnpm application core with web/PWA and desktop platform adapters; Tauri 2/Rust/Cargo preferred desktop shell pending F01 | Electron fallback if native spike fails; platform-independent TS logic/contracts, not a second backend. |
| D04 | Baseline | Plugin-first with non-replaceable trusted kernel; built-ins consume versioned extension contracts | Do not run arbitrary npm/Rust third-party code in privileged host. Declarative first-party UI and isolated standard MCP Apps in alpha; arbitrary executable UI plugins later. Superseded in part by D23 (isolated publisher apps from signed, reviewed packages). Declarative generative-UI compositions: see the [D23 amendment](#amendment-to-d23-2026-12-02-mini-app-direction). |
| D05 | Baseline | Home-cell routing, PostgreSQL authoritative, scoped desktop SQLite / web memory or IndexedDB cache | No cross-cell shared DB; no global chat DB or active-active writes. Browser persistence policy-gated; no sensitive service-worker cache by default. |
| D06 | Spike | Centrifugo + Valkey for realtime; scoped connection/subscription authorization; REST durable writes, WS event delivery | Self-built Go WS fallback if revocation/recovery gates fail. Keep durable event cursor independent of transport history. |
| D07 | Baseline | Transactional PostgreSQL outbox and bounded workers initially | NATS JetStream later only when measurable lag/contention requires it; no duplicate broker just for fashion. |
| D08 | Baseline | Private R2/S3 attachments, direct authorized upload, separate scanning/transform | Local filesystem/S3 for self-hosted; no binary payload in chat or blind reuse of runtime workspace storage. |
| D09 | Baseline | DevBox Workbench as first-party extension; remote PTY/TUI first, structured Chat second | ACP/SDK adapters per runtime; do not parse ANSI into authoritative chat; no assumed TUI/chat session migration. |
| D10 | Baseline | Separate DevBox execution worker and session gateway before broad shared access | gVisor on supported Linux hosts; no raw Docker fallback or host shell; fence by generation and lease. |
| D11 | Baseline / Spike | Modes A collaborative background, B delegated attended foreground (main line since 2026-12-05), C autonomous isolated desktop; macOS/Windows/Linux capability-based; adaptive concurrency and configurable governance via Rust Device Broker | No approved dependency. Exclusive global input, current Dewee + local authority, stop. No unattended personal desktop. See [ADR 0007](docs/adr/0007-device-broker.md). Goal and provider decision **accepted by the coordinator under the owner's delegation (2026-12-05)** ([decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361), superseding the same-day least-enabling one; [follow-up decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434972413) on the self-test channel, the `computer_use` switch, takeover and beta signing; [screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211): a locked session is never driven, opt-in per-session keep-awake, unattended work goes to #19): agents control the whole computer through the desktop app (capture plus pointer and keyboard), with B as the main line; macOS and Linux first (macOS: ScreenCaptureKit, CGEvent, AX on public APIs with Screen Recording and Accessibility granted by the person; Linux: xdg-desktop-portal RemoteDesktop and ScreenCast over PipeWire on Wayland, XTest plus capture behind in-app consent on X11), Windows after and re-scoped; Cua Driver and computer-use-rs bundled NO-GO; no private SPI or self-approved prompts. Providers merge dark after the broker foundation, reachable only through its policy path; use in a public beta needs a staging-only server switch plus explicit on-device consent; offline stop; independent security review per provider; physical Linux Wayland stays an open release gate ([P0 report](plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md), [review](plans/reports/261203-1530-code-reviewer-computer-use-p0-security-review.md)). |
| D12 | Spike | Cloudflare edge/Workers/R2 plus existing Dewee infrastructure, Linux K8s or Docker Compose | Confirm actual regions, cost, residency, HA and load; portable interfaces, no Cloudflare requirement for on-prem. |
| D13 | Deferred (superseded in part by D23) | WebRTC/SFU calls, arbitrary sandboxed UI plugins, public marketplace, local external runtimes | Establish seams now, deliver only if real usage justifies; signed private catalog first. D23 brings the designed community mini-app catalog and isolated publisher apps into scope; calls and local external runtimes stay deferred. Mini-app direction: see the [D23 amendment](#amendment-to-d23-2026-12-02-mini-app-direction). |
| D14 | Baseline | Secure authorization and trace parity across Gateway, desktop, CCP/RGD, CLI and appropriately scoped MCP | No new generic privileged proxy, no UI-only authorization. |
| D15 | Owner | Product launch scope, staffing, pricing, supported OS versions, enterprise retention/data residency | Actual scope requires product owner and security review; use measured agent-slice throughput, not human labor estimates. |
| D16 | Baseline | First-party Dewee SSO and conversational onboarding across web/PWA and desktop | Web BFF session cookie, native OIDC/PKCE and separate desktop credentials; canonical provisioning and Setup Concierge. See [onboarding](docs/ONBOARDING.md). |
| D17 | Baseline / Deferred delivery | Federation-ready identities, room ownership and policy from alpha; cross-workspace rooms, DMs, agents/resources follow explicit bilateral approval | Owner-anchored shared context, no global DB/tenant membership; same-cell then cross-cell/independent deployment. See [federation](docs/FEDERATION.md). |
| D18 | Baseline | Agent-first execution slices, independent review and measured calendar throughput | No human-hour estimate; reforecast after P0. See [plan](plans/IMPLEMENTATION.md). |
| D19 | Baseline | First-class MCP host and server interoperability; modern stable protocol, native Apps, Tasks, MRTR/forms, stable authorization extensions | Dewee owns invocation and policy, Dewee client renders; legacy explicit; beta/drafts gated. See [MCP](docs/MCP.md). |
| D20 | Baseline | Agent Plugins 1.0.0 portable format and Claude/ChatGPT/Codex adapters; native UI SDK is host-specific overlay | No vendor credential import or blanket hook/runtime parity; standard Apps before OpenAI extensions. See [compatibility](docs/PLUGIN-COMPATIBILITY.md). |
| D21 | Baseline | MVP-first vertical releases; G1 real existing Dewee chat before native room, G2 self-service onboarding, G3–G5 real collaboration/MCP; separately gated G6 DevBox | Retain target scope; [MVP roadmap](plans/MVP.md) governs first pilot sequencing; [gap audit](docs/MVP-GAP-AUDIT.md), [evidence ledger](plans/EVIDENCE.md). No mock counts as product readiness. |
| D22 | Baseline | Simultaneous web/PWA and desktop delivery from G0, shared capability-based G1–G7 gates; no separate account, backend or repo for web/desktop | Compatible independent hotfixes/rollbacks; public launch coordinated. Native mobile is a separate public Apache-2.0 Swift/Kotlin repository, parallel delivery with independent release gates and progressive parity; shared versioned Gateway contracts, fixtures and design specs, not React UI. See [mobile decisions](https://github.com/nextlevelbuilder/dewee-mobile-app/blob/main/DECISIONS.md). |
| D23 | Baseline | Keep every feature in the design canvas; drop or defer none (owner, 2026-12-02) | See [owner decision D23](#owner-decision-d23-keep-every-designed-feature) below, and its [2026-12-02 amendment](#amendment-to-d23-2026-12-02-mini-app-direction). |
| D24 | Baseline | Desktop in-app updates from GitHub Releases, one signed manifest per channel baked in at build time | Beta (`sh.dewee.desktop.beta`) reads only `latest-beta.json`; public-beta and stable share the production identity but read `latest-public-beta.json` and `latest-stable.json`. A stable release also becomes the public-beta manifest unless a newer rc is there, so public-beta users move on to stable and then follow stable. Downloads verify against the updater public key; installs only on Restart to update, never over unsent work. Linux deb/rpm update through the package manager. See [release channels](docs/RELEASE-CHANNELS.md#updates). Revisit for staged rollout or a dedicated update server. |

### Owner decision D23: keep every designed feature

Date: 2026-12-02 (Asia/Saigon). The product owner's words, verbatim: "Giữ đủ, làm hết" ("Keep it all, build it all").

What it decides:

- Every feature in the [design feature matrix](plans/261202-0003-client-bootstrap/design-feature-matrix.md) stays in scope. That includes each feature the upstream route-gap pass recommended dropping or deferring. Each one gets a tracking issue and a real implementation, not a placeholder.
- Where a feature depends on Dewee, the Dewee part is delivered too, through pull requests into the Dewee `dev` branch and under that repository's rules.

What it supersedes:

- The "public marketplace" and "arbitrary sandboxed UI plugins" parts of D13.
- The "arbitrary executable UI plugins later" clause of D04, for isolated publisher apps only.
- PRD R32, for isolated publisher apps from signed, reviewed packages only. Other custom UI outside MCP Apps stays under R32 (Later).
- The PRD non-goals named in [PRD scope](docs/PRD.md#scope-and-non-goals): the marketplace backend, and the CRM and Notion docs non-goal, for official business mini-apps only.

What it does not change:

- The security, authority, workspace-isolation, ship-dark and owner-approval rules in [AGENTS.md](AGENTS.md) still apply. So do the evidence rules in D21. The owner kept the features; the boundaries stay as they are.
- Every kept feature ships dark behind its own capability flag or local build switch, and each issue states the invariant that keeps it safe. The highest-risk invariants:
  - Per-server certificate trust is pinned to the server's CA certificate or SPKI, never the leaf certificate. It is explicitly confirmed in trusted native UI, revocable and never global. Trust provisioned by MDM or an admin is preferred.
  - A refund from a widget is a typed approval bound to the action and rechecked at the side effect.
  - Isolated publisher apps run only from signed, reviewed packages in an isolated origin, and hot reload is development-only behind a flag.
  - Editing an approval draft creates a new action, with a new hash and a new approval.
  - Undo uses a window the server owns.
  - Metrics and spend come from a real upstream source and are never computed estimates.
  - The community store is a signed, reviewed catalog that Dewee serves. This repository does not host a second marketplace.
- "Keep" changes scope and ownership. It does not make a feature available. Availability still comes from server capability negotiation.

Owner answers to two questions raised while planning D23 (2026-12-02, Asia/Saigon). The owner's chosen options, verbatim:

1. **Usage page headline (board 28):** "Dùng câu trung tính (Recommended)".
   - The page uses a neutral line that matches current pricing: one license per workspace, with AI model costs paid through the customer's own provider.
   - English: "One license per workspace. AI model costs go through your own provider."
   - Vietnamese: "Một giấy phép cho mỗi workspace. Chi phí mô hình AI trả qua nhà cung cấp của bạn."
   - The client does not hardcode prices. The line changes when the pricing changes. "Pay for accepted work, not tokens" is not used.
2. **Data sources for the official business mini-apps:** "Google Calendar + Sheets".
   - The calendar app and the Home "Today" card use Google Calendar. The stock and orders apps use Google Sheets. Other sources come later.
   - Connector OAuth and credentials stay server-side, in the vault and console, and never reach the WebView.
   - Reads go through typed Gateway operations scoped to the workspace.
   - Any write, such as an order change, goes through a typed approval rechecked at the side effect.

Two further owner answers (2026-12-02, Asia/Saigon), verbatim:

3. **Who reviews mini-app packages (X28):** "Cả hai" (both).
   - Packages in the official catalog are reviewed by the Dewee team. A workspace's private catalog is reviewed by that workspace's admin.
   - The trust chain is a signature plus a review record that names the reviewer role (Dewee team or workspace admin) and the catalog.
   - A package reviewed by a workspace admin is never shown as "official", and that review does not apply in another workspace.
4. **Google OAuth client for Calendar, Drive and Sheets:** "Cả hai" (both).
   - The hosted service uses Dewee's own Google app. It starts with Calendar and the least sensitive scopes.
   - The Drive and Sheets scopes on Dewee's app wait for Google's verification. Until then, a hosted workspace may bring its own OAuth client for Drive and Sheets.
   - Self-hosted deployments and workspaces may bring their own OAuth client. It is stored server-side in the vault, set up only by an owner or admin through the console's trusted credential flow, and never reaches the WebView.
   - The owner added: "Mở connector theo đúng phạm vi này, không để chúng tắt tối." The connectors are implemented for real and enabled within this scope, not left dark indefinitely. Enablement uses the normal flags: staging first, then production with the owner's go.
   - Production on Dewee's Google app needs a registered Google Cloud OAuth app (client id and secret, consent screen). This is an owner prerequisite, tracked on an upstream request.

Coordinator decisions under the owner's delegation (2026-12-02, Asia/Saigon):

5. **Crash reports (M23, #141).** Reports go only to the server's own Gateway (an upstream request). They are opt-in only and scrubbed on the device before sending. When the server has no intake, the fallback is a local export the person shares by hand. No third-party processor is used.
6. **Notes and kanban apps (#118).** Notes use Dewee knowledge documents, and the kanban app uses workspace tasks. They are not a Notion or CRM rebuild.
7. **Google OAuth app (an upstream request).** The registered app stays an owner prerequisite. The owner approved a temporary staging app, to be rotated later; it is pending owner setup. Its secret lives only in the server-side secret store.
8. **Google connection confirm step (an upstream request).** Every Google connection, personal or shared, is stored as `pending_confirmation` after the OAuth callback. It activates only when the same signed-in user confirms it through an authenticated request, within a TTL; otherwise it expires and its tokens are discarded. The client renders the pending state and the same-user confirm (#118, #128).

### Amendment to D23 (2026-12-02): mini-app direction

Date: 2026-12-02 (Asia/Saigon). Decided under the owner's mini-app delegation, by the advisor unless a point names another decider. The delegation, verbatim: "Advisor tự quyết những phần còn lại của thiết kế mini-app rồi chốt luôn" ("The advisor decides the remaining parts of the mini-app design and finalises them"). The original D23 text above is unchanged. The direction is recorded in [PRD mini-app direction](docs/PRD.md#mini-app-direction-generative-ui).

These seven points change or narrow earlier decisions, by the owner or under the owner's authorization. The owner can reverse each of them:

1. **D23 applies to packages, not to third-party MCP `ui://` apps.** The signed, reviewed-package rule covers packages. Third-party `ui://` apps from MCP servers follow PRD R44 instead: lane 4 only, off by default and enabled per MCP server by a workspace admin, labelled "Unverified", limited to that server's own tools through the Gateway, and reviewed as a package before they can be pinned or published.
2. **Shared-room consent is wider than the owner's choice (a).** Choice (a), made by the owner on 2026-12-02 and recorded on [#151](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/151#issuecomment-7333805580): in a shared room, the requester consents before each agent read of app data, and the consent is server-checked, single-use and bound to the requester, app, tool and argument digest. The requester now also consents when an app pushes context to the agent and when the agent writes to an app (host bridge, #151). These consents keep the same server-checked, single-use binding.
3. **No review SLA for community packages in beta.** The reviewer roles in answer 3 are unchanged.
4. **PRD R32 is widened.** The original D23 text above keeps "Other custom UI outside MCP Apps stays under R32 (Later)". This amendment brings generative-UI lanes 2 (core catalog) and 3 (declarative composition) into scope for beta, with option A as beta DONE; see the [PRD mini-app direction](docs/PRD.md#mini-app-direction-generative-ui). The advisor decided it under the owner's authorization, and the coordinator instructed this change to record it.
5. **Lane 3 runs only in personal DMs in beta** (U1, recorded on an upstream request, 2026-12-02, with its later `sendDataModel` correction there). This narrows point 4 and PRD R32.
   - **Personal DM** has the meaning in the [PRD mini-app direction](docs/PRD.md#mini-app-direction-generative-ui): a room whose only human member is the requester, with the agent as the other party, where the agent, the room and the app all belong to the same workspace. The Gateway decides this, never the client. A cross-workspace DM is never personal.
   - **Shared rooms.** They open for lane 3 only after its security controls (#165) pass an independent re-QA.
   - **Agent output.** When the agent writes paths on its own surface, that is agent output and needs no consent.
   - **Consent in shared rooms**, after that re-QA: consent (a) applies to every effect, and to `action.context`, `agent.message` events and pushed context.
   - **`sendDataModel`** is not consentable: the Gateway rejects it when it compiles a composition.
6. **Bridge data is desktop-only in beta** (host bridge design §1.1, #169; recorded on #158 and an upstream request). This narrows D23's shared web/PWA and desktop scope for lane 4.
   - Bridge data reaches lane-4 views only on desktop engines where #158 has closed the egress channels, WebView2 first.
   - On web/PWA, a reviewed package gets only the #133 baseline and no app data, or does not render at all, and untrusted lane-4 views stay off.
7. **G5a's official MCP App is evidenced on desktop only in beta.** Decided by the coordinator on 2026-12-02 under the owner's mini-app delegation; reversible by the owner. This narrows the PRD rule that G0–G5b and G7 need shared web/PWA and desktop evidence. Web/PWA evidence for that sample is N/A, because third-party `ui://` views, including official MCP App samples, stay off there until #158 closes the egress channels. The rest of G5a keeps its web/PWA evidence.

Published compositions are a package type listed in the same reviewed catalog that D23 describes, reviewed under the reviewer roles in answer 3. Each is signed with a composition-purpose key, never the catalog key (PRD mini-app direction, signing keys). Compositions used only inside a room or workspace, and never published, need no review.

## What makes this worth building

Dewee's durable value is agent coordination, governance and organizational knowledge. Dewee client makes that accessible in everyday work. A Slack clone alone is not a defensible product. A new terminal alone is also not a defensible product. The combination of human/agent collaboration, shared work context, safe execution and visible evidence is the hypothesis.

Validate with 3–5 design-partner teams, including a user new to Dewee and a cross-workspace pilot when approved; measure weekly accepted human+agent tasks, time-to-first accepted result, inbox resolution, adoption, failed/retried work, support incidents and cost per accepted task. Baseline metrics during alpha before setting growth targets. Do not optimize tokens or messages as proxy for customer value.

## Gates before irreversible implementation

- Verify modern/legacy MCP conformance and peer feature negotiation; exercise a real MCP App, MRTR form, durable task and portable/legacy plugin import. No advertised untested capability; independent isolation and authorization review.

- Prove a new user can create or join a workspace from Dewee client, safely resume the same server-owned onboarding, and reach a first useful task.
- Verify issuer-qualified identity, room ownership and policy contracts without granting external access; separate federation pilot requires bilateral consent and revocation tests.

- Confirm licensing and contributor policy; no private operational details, secrets or copied restricted code in this public repo.
- Demonstrate two humans and one agent in a native room using real Dewee authorization; offline/reconnect and revoked-user negative tests.
- Tauri benchmark on target OS; DevBox PTY on real gVisor; verify runtime terms and version compatibility.
- Demonstrate one official and one external declarative extension installing, refusing unauthorized actions and unloading cleanly.
- Prove device grants, verified resource-aware concurrency (exclusive global input) and emergency stop in a test app before enabling any privileged feature.
- Confirm data placement, retention, tenant isolation, recovery and budget limits. Stop release on any cross-tenant leak, host escape, unbounded privilege, unverified updater, or accepted-message loss within specified fault model.

Revisit decisions via an ADR/PR with alternatives, evidence and migration cost. Never treat this brief as a production security assessment.

## Owner decision D25–D27 (2026-12-03): C / D3 / E3

| ID | Decision |
|---|---|
| D25 | C: universal typed @ / # $ interaction, multimodal live workspace, voice controls, camera/screen, multiparty and translation; independent capability gates |
| D26 | D3: adaptive agent participation (listener/on-demand/proactive/moderator), per-track consent and human priority |
| D27 | E3: configurable knowledge lifecycle with provenance, retention and canonical promotion |

See [ADR 0013](docs/adr/0013-multimodal-live-workspace.md), [design](docs/MULTIMODAL-LIVE-WORKSPACE.md). Preserve D23 safety lanes, G7 and mobile release independence. Candidates require L0, no dependency/release approval.
## Adaptive Intelligence (owner decision, 2026-12-08)

[ADR 0015](docs/adr/0015-adaptive-intelligence.md) and [design](docs/ADAPTIVE-INTELLIGENCE.md): cross-cutting post-MVP, outcome-driven slices. Existing core decisions and trust lanes remain in force; per-consumer opt-in and qualified activation, no new dependency or release approval.
