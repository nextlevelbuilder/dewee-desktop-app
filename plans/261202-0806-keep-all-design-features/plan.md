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
| b | The upstream operation exists; it needs relay exposure | #119 decide (an upstream request), #122 (C38, an upstream request), #128 (K13 text, an upstream request), #129 (an upstream request), #130 (an upstream request), #147 (an upstream request), #148 (an upstream request), parity upstream requests |
| c | New upstream semantics on a focused issue | #112 (an upstream request), #113, #117, #118, #119 adapter (an upstream request), #120, #121, #122 (C22), #123, #124, #125, #126, #127, #128 (K14, upload), #130 (export), #131, #137, #138, #141 |
| d | Bound by an AGENTS.md invariant stated on the issue | #112, #113, #114, #115, #116, #117, #119, #123, #124, #125, #127, #128, #131, #137, #138, #139, #141, #147, #148 |

## Capability ids (#111) and their server mapping (#135)

PR #144 (merged) implements #111. It adds the kept ids to `FeatureId` and to `DEMO_CAPABILITIES` in `packages/core/src/capabilities.ts`, and exports the list as `KEPT_FEATURE_IDS`. Twelve ids are `dark` and twelve are `gated` in demo builds; PR #153 (merged) added two more `gated` ids, so the count is 12 `dark` and 14 `gated`. Production resolves all of them to `gated`. Feature lanes need to know the difference:
- A `dark` id shows its screen inside the "off in this build" frame in demo builds.
- A `gated` id shows nothing.

#135 resolves each id from the server's capability read (an upstream request); the table below matches `SERVER_ENTRIES` in `packages/core/src/server-capabilities.ts` and the copy of it (`KEPT_ENTRIES`) in `server-capabilities.test.ts`. The test does not read this file: a change to an id's entries changes all three together. The test checks that `SERVER_ENTRIES` matches its copy and proves each kept id stays `gated` until every entry it needs is `on`. An id is `live` only when its group, and its child entry where the table names one, are `on`. A kept id that enables a write needs its own server entry: `member-roles` needs `members.roles`, and `spend-caps` needs `usage.caps` (the cap read) and `usage.caps_write`. While the server does not report that entry, the id resolves to `gated`, so a group flag alone never turns it on. An upstream request reports coarse groups today; the `group.child` names below are proposals requested on an upstream request. The role-change control of #147 and the spend-cap edits of #148 sit inside the Members and Usage pages, which render in demo builds, so they have their own ids, `member-roles` and `spend-caps`, `gated` in demo builds (PR #153). The pages keep `members` and `usage`.

| Id | Demo state (#144) | Issue | Server group.child (proposal) | Upstream owner |
| --- | --- | --- | --- | --- |
| `tls-server-trust` | dark | #112 | `tls_server_trust` (read after a pinned connect; local policy first) | an upstream request |
| `apps-isolated` | dark | #113 | `packages.entry` | an upstream request |
| `apps-community` | dark | #117 (packages; also published compositions once the [mini-app direction](../../docs/PRD.md#mini-app-direction-generative-ui) gates close) | `packages.catalog` | upstream requests |
| `apps-business` | dark | #118 | `connectors.google`, `packages.install` | upstream requests |
| `widget-refund` | dark | #119 | `work.approvals` and `work.refund_adapter` (both on) | upstream requests |
| `room-pins`, `room-widgets` | gated | #120 | `chat.pins`, `chat.widgets` | an upstream request |
| `apps-host` | dark | #121 | `packages.install` | an upstream request |
| `agent-commands` | gated | #122 | `agents.commands` | an upstream request |
| `extension-commands` | dark | #122 | `packages.commands` | an upstream request |
| `channel-bridge` | dark | #123 | `chat.room_links` | an upstream request |
| `undo-send` | gated | #124 | `chat.retract` | an upstream request |
| `undo-accept` | gated | #137 | `work.accept_revert` | an upstream request |
| `approval-amend` | gated | #125 | `work.approval_amend` | an upstream request |
| `task-pause`, `task-templates` | gated | #126 | `work.task_pause`, `work.task_templates` | upstream requests |
| `work-metrics` | gated | #127 | `usage.work_metrics` | upstream requests |
| `knowledge-write` | gated | #128 | `knowledge.write` | upstream requests |
| `knowledge-drive` | dark | #128 | `connectors.google_drive` | an upstream request |
| `agent-admin` | dark | #129 | `agents.write` | an upstream request |
| `audit-export` | dark | #130 | `activity.export` | an upstream request |
| `approval-policy` | dark | #131 | `policy.agent_approvals` | an upstream request |
| `search` | gated | #138 | `search` | an upstream request |
| `crash-reports` | gated | #141 | `diagnostics.crash_reports` | an upstream request |
| `member-roles` | gated (PR #153) | #147 | `members.roles` (requested on an upstream request) | an upstream request |
| `spend-caps` | gated (PR #153) | #148 | `usage.caps` (requested on an upstream request) and `usage.caps_write` | an upstream request |

No id: #114 (an explicit Cargo feature `dev-reload` and a web build flag, both off in release), #115 and #116 (the native `app_view_origin` command from #85), #139 (local managed policy), #140 (a local preference).

**Parity gate.** A relay child flag in an upstream parity domain stays off, and its client issue is not done, until that domain's parity issue lands: approvals an upstream request, team tasks an upstream request, usage and caps an upstream request, members an upstream request.

## Data flow (every kept feature)

1. Gateway operation (authority, tenant scope, audit).
2. Signed provisioning path.
3. CCP relay `/api/client/v1` (OAuth scope, child flag of `first_party_clients`, `Idempotency-Key`, error codes per an upstream request).
4. Either the web BFF allowlist (cookie session), or the desktop typed host command (token in Rust).
5. Client adapter in `@dewee/core`: the relay integrator adds the `ClientMethod` and a parser built from the merged route's real shape.
6. A screen, gated by its capability id resolved through #135.

No step may be skipped or replaced by a generic proxy.

## Waves

A wave item starts only when its listed blockers are merged into `dev`, in the client or in dewee. Nothing starts on a proposed contract.

| Wave | Repo | Items | Blocked by |
| --- | --- | --- | --- |
| U-A (running, not this plan) | dewee | upstream requests (relay routes) | In flight with the routes agent |
| C-0 | client | #111 (PR #144, merged); then #135 | #111: nothing. #135: an upstream request; web part ready (#108 has merged); desktop part takes the desktop shared files when ready |
| U-B | dewee | upstream requests (text create); an upstream request (agent writes); an upstream request (TLS trust capability); parity upstream requests | an upstream request after an upstream request. An upstream request after an upstream request. An upstream request after an upstream request. Each parity issue after its domain's U-A route |
| C-1 | client | #139; #112 (design note first); #114, #115, #116; #140 | #139 after #107 and, for the desktop shared files, #85. #112 after #139 and an upstream request. #114, #115 and #116 after #85; #114 also after #93. #140 after #111. Desktop shared files go by readiness (below) |
| External | dewee | an upstream request (MCP conformance and Apps bridge) gates #118 and #121; an upstream request (attachments) gates the upload half of #128 (an upstream request) | Delivery owners: the G5a lane (client epic #7) delivers an upstream request and the G7 lane (client epic #10) delivers an upstream request, each under dewee's claim rule. Neither is claimed yet (open item below) |
| U-C | dewee | upstream requests (review pipeline), then an upstream request, which depends on both; an upstream request (catalog listing); an upstream request (pins, widgets, retract window), then an upstream request (room link); an upstream request (acceptance revert), then an upstream request (metrics); an upstream request (run budget); upstream requests (Google connectors), then an upstream request (refund adapter); an upstream request (amend); an upstream request (cadence policy); upstream requests (pause, templates); upstream requests (spend dimensions); an upstream request (after an upstream request); an upstream request (after an upstream request); an upstream request (search); an upstream request (crash report intake) | Each under its own claim; no claim taken here |
| C-2 | client | Everything else: #113, #117–#131 not listed above, #137, #138, #141, #147, #148 | #135 and #96 part 2 merged, plus each issue's own gate below |

C-2 gates per issue:
- **#113:** #85 and #93 (draft PR #133), an upstream request (after upstream requests).
- **#117:** Upstream requests; onboarding part after #89.
- **#118:** #121, upstream requests; notes after an upstream request, board after an upstream request.
- **#119:** Upstream requests. The decide route alone never enables it.
- **#120:** An upstream request, #121.
- **#121:** #85, #93, upstream requests.
- **#122:** Upstream requests, #121.
- **#123:** Upstream requests.
- **#124:** An upstream request.
- **#125:** Upstream requests.
- **#126:** Upstream requests.
- **#127:** Upstream requests.
- **#128:** Upstream requests (text) first; an upstream request (upload); an upstream request (Drive); an upstream request (K15 search).
- **#129:** Upstream requests.
- **#130:** Upstream requests.
- **#131:** An upstream request.
- **#137:** An upstream request.
- **#138:** An upstream request.
- **#141:** An upstream request and a privacy review.
- **#147:** Upstream requests, PR #153 (`member-roles`).
- **#148:** Upstream requests, PR #153 (`spend-caps`).

## Lanes and file ownership (client)

No two parallel lanes edit the same file. Each shared file below has exactly one owner at a time.

| Lane | Issues | Owns |
| --- | --- | --- |
| Core ids | #111, then #135 | `packages/core/src/capabilities.ts` (sole owner); #135 also edits `apps/web/src/bff/bff-runtime.ts` and `apps/desktop/src/desktop-session.ts` (desktop shared-file rule) |
| Relay integrator | every wire-up slice | `packages/core/src/protocol.ts` (`CLIENT_METHODS`), the `apps/web/src/bff/*` allowlist, desktop relay commands, and `packages/core/src/index.ts` and `packages/app-core/src/runtime.tsx` after #93 releases them. It alone adds `ClientMethod` entries, one route at a time, in merge order. Can start: #108 has merged |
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
- **#30:** app-store, detail, install and SDK screens.
- **#89:** onboarding test.
- **G3 room lanes (#5):** rooms and composer.
- **Resolved:** #102, #107, #108 and #144 have merged, and #110 is closed. #111 stays open although PR #144 implements it; it closes when its done box is checked.

## Risks

| Risk | Likelihood × impact | Mitigation |
| --- | --- | --- |
| A certificate trust bug lowers TLS for other hosts (#112) | Medium × high | CA or SPKI pin per origin, never the leaf; trusted native confirmation; a test that other origins are unchanged; security review |
| The browser sign-in leg cannot be pinned (#112) | High × medium | Require an OS or MDM-installed CA (#139) and say so; never ask the person to click through |
| An isolated app escapes its frame (#113–#116) | Medium × high | Reuse the #85 and #93 escape probes per OS; Security QA before each platform is enabled |
| A refund is decided by app content, the wrong person, or twice (#119) | Low × high | Host-rendered controls; enabled only with an upstream request; idempotency; recheck at the side effect |
| A workspace-reviewed package is shown as official (#113, #117) | Medium × medium | Review record with reviewer role (an upstream request, served by an upstream request); a test per surface |
| A Google connection activates for the wrong person (#118, #128) | Low × high | `pending_confirmation` and a same-user authenticated confirm with a TTL (an upstream request); the client shows "Connect <google email>?" and tests expiry, a different user, and a confirm after sign-out or a workspace switch |
| An undo window has a client-side race (#124, #137) | Medium × medium | The server owns the window; there is no client delay |
| Metrics computed in the client (#127) | Medium × medium | Server-computed (upstream requests); a test that the client does no arithmetic |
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
2. **Official business apps (#118):** "Google Calendar + Sheets". The calendar uses Google Calendar; stock and orders use Google Sheets (an upstream request).
3. **Package review (#113, #117):** "Cả hai". The Dewee team reviews the official catalog; a workspace admin reviews that workspace's private catalog. The review record names the reviewer role, and an admin-reviewed package is never shown as official (upstream requests).
4. **Google OAuth (#118, #128):** "Cả hai". The hosted service uses Dewee's Google app, starting with Calendar and the least sensitive scopes; Drive and Sheets on that app wait for Google's verification, and until then hosted workspaces may bring their own client. Self-hosted deployments and workspaces may bring their own client, stored in the vault and set up only by an owner or admin in the console (upstream requests).
   - The owner also said: "Mở connector theo đúng phạm vi này, không để chúng tắt tối." The connectors are built for real and enabled within this scope, not left dark: staging first, then production with the owner's go.

## Coordinator decisions (2026-12-02, under the owner's delegation)

Recorded under D23 in DECISIONS.md.

- **Crash reports (#141):** only to the server's own Gateway (an upstream request), opt-in only, scrubbed on the device first; local export is the fallback; no third-party processor.
- **Notes and kanban apps (#118):** notes use Dewee knowledge documents; the kanban app uses workspace tasks.
- **Google OAuth app (an upstream request):** an owner prerequisite. The owner approved a temporary staging app, to be rotated later; it is pending owner setup.
- **Google connection confirm (upstream requests):** every Google connection, personal and shared, is `pending_confirmation` until the same user confirms it through an authenticated request within a TTL. #118 (Calendar and Sheets) and #128 (Drive) render the pending state with a "Connect <google email>?" confirm and the expiry, and call the confirm through the relay.

## Owner prerequisites and open items

- **Prerequisite:** a registered Google Cloud OAuth app for Dewee's hosted service. Upstream has no Google connector for Calendar, Drive or Sheets today; tracked on an upstream request. A temporary staging app is approved, pending owner setup. Bring-your-own clients do not wait for it.
- **Open:** Upstream requests have named delivery lanes (G5a for an upstream request, G7 for an upstream request) but no claim yet. #118, #121 and the upload half of #128 cannot finish until they are claimed and merged.

## Assumptions

- **U20 (#131).** The agent approval policy is a workspace page with an admin ceiling; a room can only narrow it.
- **Z09 (#124).** Undo send is a server retract inside the window, not a delayed send.
