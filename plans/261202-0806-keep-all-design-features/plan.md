---
title: "Keep every designed feature: dependency-ordered delivery"
description: "Waves, lanes and gates to implement every design feature the owner kept on 2026-12-02 (D23), client and upstream."
status: pending
priority: P1
effort: "6 waves; 29 client issues; upstream owners per matrix §5.6"
branch: docs/keep-all-design-features
tags: [keep-all, d23, scope, upstream, mini-apps, rooms, approvals]
created: 2026-12-02
---

# Keep every designed feature (D23)

The owner decided on 2026-12-02: "Giữ đủ, làm hết". No designed feature is dropped. Each formerly dropped or unassigned row now has a client issue and an upstream owner; the map is [design matrix §5.6](../261202-0003-client-bootstrap/design-feature-matrix.md). This plan orders the work. It contains no estimates in hours: throughput is measured from accepted PRs (D18).

A bare `#N` is a client issue or PR in this repository. Every upstream number is written `dewee#N` (nextlevelbuilder/dewee).

## Outcome and acceptance

Done means, per client issue:
- **Wired.** The slice calls the real route it depends on: the relay route through the web BFF and the desktop host command, or, for a client-only feature, the real native or browser path.
- **Dark, then verified.** It runs behind its dark capability id or local switch and is verified on staging once the route exists. Issues with no route (#111, #139, #140) state their own done condition.
- **States and invariant.** Its denied, pending, revoked and recovery states are tested, its invariant is proved by a test, and its parity table is filled in with evidence.

Fixtures are for tests only. A fixture-backed screen never closes an issue and is never listed in `plans/EVIDENCE.md`. Until its route merges, a feature renders its gated or dark state. Nobody flips a kept id to `demo`; feature tests build their own capability map with `createCapabilities(...)`. Every client issue carries this rule in its acceptance criteria.

## Classes

| Class | Meaning | Issues |
| --- | --- | --- |
| a | Client-only | #111, #135, #112 (part), #114, #115, #116, #121 (part), #139, #140 |
| b | The upstream operation exists; it needs relay exposure | #119 decide (dewee#3367), #122 (C38, dewee#3371), #128 (K13 text, dewee#3387), #129 (dewee#3409), #130 (dewee#3373), #147 (dewee#3372), #148 (dewee#3369), parity dewee#3405–dewee#3408 |
| c | New upstream semantics on a focused issue | #112 (dewee#3404), #113, #117, #118, #119 adapter (dewee#3397), #120, #121, #122 (C22), #123, #124, #125, #126, #127, #128 (K14, upload), #130 (export), #131, #137, #138, #141 |
| d | Bound by an AGENTS.md invariant stated on the issue | #112, #113, #114, #115, #116, #117, #119, #123, #124, #125, #127, #128, #131, #137, #138, #139, #141, #147, #148 |

## Capability ids (#111) and their server mapping (#135)

PR #144 (merged) implements #111. It adds the kept ids to `FeatureId` and to `DEMO_CAPABILITIES` in `packages/core/src/capabilities.ts`, and exports the list as `KEPT_FEATURE_IDS`. Twelve ids are `dark` and twelve are `gated` in demo builds; production resolves all of them to `gated`. Feature lanes need to know the difference:
- A `dark` id shows its screen inside the "off in this build" frame in demo builds.
- A `gated` id shows nothing.

#135 then resolves each id from the server's capability read (dewee#3366). An id is `live` only when its group, and its child entry where the upstream issue adds one, are `on`. dewee#3366 reports coarse groups today; the `group.child` names below are proposals requested on dewee#3366. The role-change control of #147 and the spend-cap edits of #148 sit inside the Members and Usage pages, which render in demo builds, so they have their own ids, `member-roles` and `spend-caps`, `gated` in demo builds (PR #153). The pages keep `members` and `usage`.

| Id | Demo state (#144) | Issue | Server group.child (proposal) | Upstream owner |
| --- | --- | --- | --- | --- |
| `tls-server-trust` | dark | #112 | `tls_server_trust` (read after a pinned connect; local policy first) | dewee#3404 |
| `apps-isolated` | dark | #113 | `packages.entry` | dewee#3390 |
| `apps-community` | dark | #117 | `packages.catalog` | dewee#3417, dewee#3416 |
| `apps-business` | dark | #118 | `connectors.google`, `packages.install` | dewee#3395, dewee#3233 |
| `widget-refund` | dark | #119 | `work.approvals` and `work.refund_adapter` (both on) | dewee#3367, dewee#3397 |
| `room-pins`, `room-widgets` | gated | #120 | `chat.pins`, `chat.widgets` | dewee#3230 |
| `apps-host` | dark | #121 | `packages.install` | dewee#3233 |
| `agent-commands` | gated | #122 | `agents.commands` | dewee#3371 |
| `extension-commands` | dark | #122 | `packages.commands` | dewee#3233 |
| `channel-bridge` | dark | #123 | `chat.room_links` | dewee#3400 |
| `undo-send` | gated | #124 | `chat.retract` | dewee#3230 |
| `undo-accept` | gated | #137 | `work.accept_revert` | dewee#3231 |
| `approval-amend` | gated | #125 | `work.approval_amend` | dewee#3398 |
| `task-pause`, `task-templates` | gated | #126 | `work.task_pause`, `work.task_templates` | dewee#3401, dewee#3402 |
| `work-metrics` | gated | #127 | `usage.work_metrics` | dewee#3403, dewee#3418 |
| `knowledge-write` | gated | #128 | `knowledge.write` (child `knowledge.upload`) | dewee#3387, dewee#3410 |
| `knowledge-drive` | dark | #128 | `connectors.google_drive` | dewee#3388 |
| `agent-admin` | dark | #129 | `agents.write` | dewee#3409 |
| `audit-export` | dark | #130 | `activity.export` | dewee#3386 |
| `approval-policy` | dark | #131 | `policy.agent_approvals` | dewee#3399 |
| `search` | gated | #138 | `search` | dewee#3411 |
| `crash-reports` | gated | #141 | `diagnostics.crash_reports` | dewee#3415 |
| `member-roles` | gated (PR #153) | #147 | `members.roles` | dewee#3372 |
| `spend-caps` | gated (PR #153) | #148 | `usage.caps_write` | dewee#3369 |
| `apps-bridge-agent-tools`, `apps-bridge-messages`, `apps-bridge-tool-calls`, `apps-bridge-media` | not yet added (proposals) | #151 | `app_bridge_agent_tools`, `app_bridge_messages`, `app_bridge_tool_calls`, `app_bridge_media` | dewee#3419 (media also dewee#3234) |

No id: #114 (an explicit Cargo feature `dev-reload` and a web build flag, both off in release), #115 and #116 (the native `app_view_origin` command from #85), #139 (local managed policy), #140 (a local preference).

**Parity gate.** A relay child flag in a dewee#3389 domain stays off, and its client issue is not done, until that domain's parity issue lands: approvals dewee#3405, team tasks dewee#3406, usage and caps dewee#3407, members dewee#3408.

## Data flow (every kept feature)

1. Gateway operation (authority, tenant scope, audit).
2. Signed provisioning path.
3. CCP relay `/api/client/v1` (OAuth scope, child flag of `first_party_clients`, `Idempotency-Key`, error codes per dewee#3361).
4. Either the web BFF allowlist (cookie session), or the desktop typed host command (token in Rust).
5. Client adapter in `@dewee/core`: the relay integrator adds the `ClientMethod` and a parser built from the merged route's real shape.
6. A screen, gated by its capability id resolved through #135.

No step may be skipped or replaced by a generic proxy.

## Waves

A wave item starts only when its listed blockers are merged into `dev`, in the client or in dewee. Nothing starts on a proposed contract.

| Wave | Repo | Items | Blocked by |
| --- | --- | --- | --- |
| U-A (running, not this plan) | dewee | dewee#3366–dewee#3370, dewee#3373, dewee#3374 (relay routes) | In flight with the routes agent |
| C-0 | client | #111 (PR #144, merged); then #135 | #111: nothing. #135: dewee#3366; web part after #108; desktop part takes the desktop shared files when ready |
| U-B | dewee | dewee#3371, dewee#3372, dewee#3375, dewee#3381, dewee#3382; dewee#3387 (text create); dewee#3409 (agent writes); dewee#3404 (TLS trust capability); parity dewee#3405–dewee#3408 | dewee#3387 after dewee#3370. dewee#3409 after dewee#3371. dewee#3404 after dewee#3366. Each parity issue after its domain's U-A route |
| C-1 | client | #139; #112 (design note first); #114, #115, #116; #140 | #139 after #107 and, for the desktop shared files, #85. #112 after #139 and dewee#3404. #114, #115 and #116 after #85; #114 also after #93. #140 after #111. Desktop shared files go by readiness (below) |
| External | dewee | dewee#3232 (MCP conformance and Apps bridge) gates #118 and #121; dewee#3234 (attachments) gates the upload half of #128 (dewee#3410) | Delivery owners: the G5a lane (client epic #7) delivers dewee#3232 and the G7 lane (client epic #10) delivers dewee#3234, each under dewee's claim rule. Neither is claimed yet (open item below) |
| U-C | dewee | dewee#3233 and dewee#3416 (review pipeline), then dewee#3390, which depends on both; dewee#3417 (catalog listing); dewee#3230 (pins, widgets, retract window), then dewee#3400 (room link); dewee#3231 (acceptance revert), then dewee#3403 (metrics); dewee#3418 (run budget); dewee#3395 and dewee#3388 (Google connectors), then dewee#3397 (refund adapter); dewee#3398 (amend); dewee#3399 (cadence policy); dewee#3401 and dewee#3402 (pause, templates); dewee#2865 and dewee#2757 (spend dimensions); dewee#3386 (after dewee#3373); dewee#3410 (after dewee#3234); dewee#3411 (search); dewee#3415 (crash report intake) | Each under its own claim; no claim taken here |
| C-2 | client | Everything else: #113, #117–#131 not listed above, #137, #138, #141, #147, #148 | #135 and #96 part 2 merged, plus each issue's own gate below |
| C-3 (bridge) | client and dewee | #151 (two-way mini-app and host bridge) and dewee#3419 (its Gateway side) | After #134 (desktop origin), #93 (draft PR #133, the nonce bridge), #7 (G5a MCP Apps host and stable tool flow), #121, dewee#3232 and dewee#3233; the media slice also after dewee#3234. Apps lane on `features/apps/panel/bridge*.ts` after #93 releases `panel/*`; the relay integrator adds the `ClientMethod` entries. Security QA of the protocol before any bridge id leaves `dark`. Design: `plans/reports/261202-0950-design-mini-app-host-bridge.md` |

C-2 gates per issue:
- **#113:** #85 and #93 (draft PR #133), dewee#3390 (after dewee#3233 and dewee#3416).
- **#117:** dewee#3417, dewee#3416, dewee#3233; onboarding part after #89.
- **#118:** #121, dewee#3395, dewee#3233, dewee#3374, dewee#3232; notes after dewee#3387, board after dewee#3368.
- **#119:** dewee#3397, dewee#3367, dewee#3395, dewee#3405. The decide route alone never enables it.
- **#120:** dewee#3230, #121.
- **#121:** #85, #93, dewee#3233, dewee#3374, dewee#3232.
- **#122:** dewee#3371, dewee#3233, #121.
- **#123:** dewee#3400, dewee#3230.
- **#124:** dewee#3230.
- **#125:** dewee#3398, dewee#3367, dewee#3405.
- **#126:** dewee#3401, dewee#3402, dewee#3368, dewee#3406.
- **#127:** dewee#3403, dewee#3418, dewee#3369, dewee#3407, dewee#2865, dewee#2757.
- **#128:** dewee#3370 and dewee#3387 (text) first; dewee#3410 (upload); dewee#3388 (Drive); dewee#3411 (K15 search).
- **#129:** dewee#3409, dewee#3371.
- **#130:** dewee#3373, dewee#3386, dewee#3393.
- **#131:** dewee#3399.
- **#137:** dewee#3231.
- **#138:** dewee#3411.
- **#141:** dewee#3415 and a privacy review.
- **#147:** dewee#3372, dewee#3408, PR #153 (`member-roles`).
- **#148:** dewee#3369, dewee#3407, PR #153 (`spend-caps`).

## Lanes and file ownership (client)

No two parallel lanes edit the same file. Each shared file below has exactly one owner at a time.

| Lane | Issues | Owns |
| --- | --- | --- |
| Core ids | #111, then #135 | `packages/core/src/capabilities.ts` (sole owner); #135 also edits `apps/web/src/bff/bff-runtime.ts` (after #108) and `apps/desktop/src/desktop-session.ts` (desktop shared-file rule) |
| Relay integrator | every wire-up slice | `packages/core/src/protocol.ts` (`CLIENT_METHODS`), the `apps/web/src/bff/*` allowlist, desktop relay commands, and `packages/core/src/index.ts` and `packages/app-core/src/runtime.tsx` after #93 releases them. It alone adds `ClientMethod` entries, one route at a time, in merge order. Starts after #108 merges |
| Desktop isolation | #113, #114, #115, #116 | `apps/desktop/src-tauri/src/app_view_scheme.rs` and per-OS `tauri.*.conf.json`, as handed over by #85. Runs after #85 and #93 in the same lane: no third isolation lane |
| Desktop trust | #139, #112 | New preset and TLS trust modules in `apps/desktop/src-tauri/src/`, `auth/api.rs` and `auth/*` after #107, a native confirmation window, and `screens/login/server-panel.tsx` |
| Apps | #117, #118, #121 | `features/apps/**` except `panel/*` until #93 merges; `screens/app-store/**`; `screens/{app-detail,app-install,app-sdk}/**` after #30 releases them (#113 and #119 add section files only); `shell/mini-app-dock.tsx`, `shell/dock-persistence.ts` |
| Rooms | #120, #123, #124 | `features/conversation/{room,room-header,room-sidebar}.tsx`, `widget-messages.ts`, `widgets/*` except `approval-card.tsx` (including `task-widget.tsx`, which #126 changes only after this lane releases it), `screens/new-room/**`. Coordinates with the G3 room lanes (#5) |
| Composer and palette | #122, then #138 | `features/conversation/composer.tsx` and `shell/command-palette.tsx`, after the G3 room lanes (#5) release the composer |
| Work | #119, #125, #126, #137, and the W18 and W30 tiles of #127 | `features/work/**`, `features/conversation/widgets/approval-card.tsx`, `screens/{inbox,tasks,mcp-task}/**` |
| Admin | #127 (except its Work tiles), #128, #129, #130, #131, #140, #141, #147, #148 | `screens/{usage,knowledge,audit,members,agents}/**`, `screens/settings/**`, a new policy screen, `screens/shared/room-panel.tsx` |

**Desktop shared files** (`apps/desktop/src-tauri/src/lib.rs`, `capabilities/default.json`, `Cargo.toml`, `Cargo.lock`, `build.rs`, `apps/desktop/src/desktop-session.ts`) have one owner at a time. #107 has merged; #85 takes them next. After that they go by readiness: whichever PR among #135's desktop part, #139, #112, #114, #115, #116, #113 and the relay integrator's desktop commands is ready next takes them, and the others rebase after it merges. A slow #112 therefore never stalls the isolation work. Each lane puts its commands in its own module and adds only a registration line.

**Settings navigation.** The canonical list is `SETTINGS_SECTIONS` in `packages/app-core/src/shell/nav.ts`, rendered by `shell/settings-nav.tsx`. `dev` also has local copies in `screens/settings/settings-nav.tsx`, `screens/usage/settings-nav.tsx` and `screens/audit/settings-nav.tsx`. The Admin lane's first PR converges those copies onto `SETTINGS_SECTIONS`; until it merges, no other PR adds a settings entry. After that, new pages (#112's Settings, Server section, #131, #140, #141, #148) add one entry to `SETTINGS_SECTIONS` and their own section file.

**Registration files** (`packages/app-core/src/routes.ts`, `shell/nav.ts`, `shell/messages.ts`, `shell/settings-nav.tsx`) take append-only registration lines. Only the earliest open PR in the C-2 order may touch them; the next one rebases after it merges.

**Home** (`screens/home/{index,home-cards}.tsx`) takes one issue at a time, in this order: #117 (A24), #118 (A22), #127 (A21). Each card is a new file, and only the registration line moves between owners.

**Collisions with in-flight work:**
- **#153 (draft):** `packages/core/src/capabilities.ts` and the production-gated tests (#144 has merged).
- **#96 part 2:** it threads an `AbortSignal` through `Transport.request` (`packages/core/src/transport.ts`), `bff-transport.ts` and the read hooks, and rewrites `features/conversation/errors.ts`. C-2 starts after it merges.
- **#93 (draft PR #133):** `features/apps/panel/*`, `runtime.tsx`, `packages/core/src/index.ts`, `docs/MCP.md` until it merges.
- **#85 (in progress):** desktop shared files and the view scheme. Its design is `plans/reports/261202-0818-design-desktop-app-view-origin.md`.
- **#108:** `apps/web/src/bff/*`, `apps/web-worker/*`, `packages/app-core/src/index.ts`.
- **#30:** app-store, detail, install and SDK screens.
- **#89:** onboarding test.
- **G3 room lanes (#5):** rooms and composer.
- **Resolved:** #102, #107 and #144 have merged, and #110 is closed.

## Risks

| Risk | Likelihood × impact | Mitigation |
| --- | --- | --- |
| A certificate trust bug lowers TLS for other hosts (#112) | Medium × high | CA or SPKI pin per origin, never the leaf; trusted native confirmation; a test that other origins are unchanged; security review |
| The browser sign-in leg cannot be pinned (#112) | High × medium | Require an OS or MDM-installed CA (#139) and say so; never ask the person to click through |
| An isolated app escapes its frame (#113–#116) | Medium × high | Reuse the #85 and #93 escape probes per OS; Security QA before each platform is enabled |
| A refund is decided by app content, the wrong person, or twice (#119) | Low × high | Host-rendered controls; enabled only with dewee#3397; idempotency; recheck at the side effect |
| A workspace-reviewed package is shown as official (#113, #117) | Medium × medium | Review record with reviewer role (dewee#3416, served by dewee#3390); a test per surface |
| A Google connection activates for the wrong person (#118, #128) | Low × high | `pending_confirmation` and a same-user authenticated confirm with a TTL (dewee#3395); the client shows "Connect <google email>?" and tests expiry, a different user, and a confirm after sign-out or a workspace switch |
| An undo window has a client-side race (#124, #137) | Medium × medium | The server owns the window; there is no client delay |
| Metrics computed in the client (#127) | Medium × medium | Server-computed (dewee#3403, dewee#3418); a test that the client does no arithmetic |
| Upstream issues are slow or reshaped (U-C) | High × medium | Features stay gated; nothing counts as done on fixtures |
| Collisions with in-flight PRs | High × low | One owner per shared file; the rules above |

## Backwards compatibility

Nothing existing changes shape, so there are no data or API migrations in the client:
- New capability ids resolve to `gated` on servers that do not advertise them, so older servers keep today's behavior.
- Relay additions are new routes under new scopes. Existing sign-ins get `scope_required` until the person signs in again.
- Removing a non-goal from the PRD changes scope, not any shipped contract.

Upstream migrations follow dewee's PG and SQLite rules, per issue.

## Rollback

Every slice ships dark. To roll back, turn off the server child flag (the kill switch wins) or the client id. Then revert the PR. Docs-only changes revert cleanly. Upstream rollback follows dewee's PG and SQLite migration rules within each issue.

## Test matrix

| Level | Covers |
| --- | --- |
| Unit | Parsers built from merged relay shapes; capability resolution (#135); the invariant per issue |
| Integration | Each feature with the flag off, denied, pending, revoked, unknown outcome and reconnect, on both hosts' adapters |
| End to end | One journey per issue on web/PWA and desktop against staging; escape probes for #113–#116 on real WebViews; #112 against a private-CA server; #119 hostile-frame test; #139 on real managed devices |

## Owner decisions (2026-12-02)

All four owner questions are answered and recorded under D23 in DECISIONS.md.

1. **Board 28 headline (#127):** "Dùng câu trung tính (Recommended)". A neutral line that matches current pricing: one license per workspace, model costs paid through the customer's own provider.
2. **Official business apps (#118):** "Google Calendar + Sheets". The calendar uses Google Calendar; stock and orders use Google Sheets (dewee#3395).
3. **Package review (#113, #117):** "Cả hai". The Dewee team reviews the official catalog; a workspace admin reviews that workspace's private catalog. The review record names the reviewer role, and an admin-reviewed package is never shown as official (dewee#3416, dewee#3390, dewee#3233).
4. **Google OAuth (#118, #128):** "Cả hai". The hosted service uses Dewee's Google app, starting with Calendar and the least sensitive scopes; Drive and Sheets on that app wait for Google's verification, and until then hosted workspaces may bring their own client. Self-hosted deployments and workspaces may bring their own client, stored in the vault and set up only by an owner or admin in the console (dewee#3395, dewee#3388).
   - The owner also said: "Mở connector theo đúng phạm vi này, không để chúng tắt tối." The connectors are built for real and enabled within this scope, not left dark: staging first, then production with the owner's go.

## Owner request: mini-app and host bridge (2026-12-02)

Relayed by the coordinator on #132, verbatim: "Mini-app và Tauri app nên có thể giao tiếp được với nhau, vd như cho phép dewee agent điều khiển mini-app, hoặc mini-app trả ngược kết quả phản hồi vào phần chat của Tauri app,..." and "Giao tiếp của Mini-app và Tauri app cần hỗ trợ cả multi-media nữa". It is wave C-3: #151 and dewee#3419, recorded as D23 item 9.

## Coordinator decisions (2026-12-02, under the owner's delegation)

Recorded under D23 in DECISIONS.md.

- **Crash reports (#141):** only to the server's own Gateway (dewee#3415), opt-in only, scrubbed on the device first; local export is the fallback; no third-party processor.
- **Notes and kanban apps (#118):** notes use Dewee knowledge documents; the kanban app uses workspace tasks.
- **Google OAuth app (dewee#3395):** an owner prerequisite. The owner approved a temporary staging app, to be rotated later; it is pending owner setup.
- **Google connection confirm (dewee#3395, dewee#3388):** every Google connection, personal and shared, is `pending_confirmation` until the same user confirms it through an authenticated request within a TTL. #118 (Calendar and Sheets) and #128 (Drive) render the pending state with a "Connect <google email>?" confirm and the expiry, and call the confirm through the relay.

## Owner prerequisites and open items

- **Prerequisite:** a registered Google Cloud OAuth app for Dewee's hosted service. Upstream has no Google connector for Calendar, Drive or Sheets today; tracked on dewee#3395. A temporary staging app is approved, pending owner setup. Bring-your-own clients do not wait for it.
- **Open:** dewee#3232 and dewee#3234 have named delivery lanes (G5a for dewee#3232, G7 for dewee#3234) but no claim yet. #118, #121 and the upload half of #128 cannot finish until they are claimed and merged.

## Assumptions

- **U20 (#131).** The agent approval policy is a workspace page with an admin ceiling; a room can only narrow it.
- **Z09 (#124).** Undo send is a server retract inside the window, not a delayed send.
