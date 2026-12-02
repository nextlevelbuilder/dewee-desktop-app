---
title: "Keep every designed feature: dependency-ordered delivery"
description: "Waves, lanes and gates to implement every design feature the owner kept on 2026-12-02 (D23), client and upstream."
status: pending
priority: P1
effort: "6 waves; 21 client issues; 15 upstream items"
branch: docs/keep-all-design-features
tags: [keep-all, d23, scope, upstream, mini-apps, rooms, approvals]
created: 2026-12-02
---

# Keep every designed feature (D23)

The owner decided on 2026-12-02: "Giữ đủ, làm hết". No designed feature is dropped. Each formerly dropped or unassigned row now has a client issue and an upstream owner; the map is [design matrix §5.6](../261202-0003-client-bootstrap/design-feature-matrix.md). This plan orders the work. It contains no estimates in hours: throughput is measured from accepted PRs (D18).

## Outcome and acceptance

Done means, per client issue:
- The feature works on web/PWA and desktop against the real upstream route, with its server capability and client flag on in a test workspace.
- Its denied, pending, revoked and recovery states are tested.
- Its invariant is proved by a test, and its parity table is filled in with evidence.

Nothing counts as done on demo fixtures. Until its route lands, a feature renders its gated or dark state.

## Classes

| Class | Meaning | Issues |
| --- | --- | --- |
| a | Client-only | #111, #112, #114, #115, #116; parts of #121 |
| b | The upstream operation exists; it needs relay exposure | #119 decide (via dewee#3367), #129 (dewee#3371), K13 in #128 (dewee#3387), C38 in #122, dewee#3389 |
| c | New upstream semantics on an owner issue | #119 side-effect binding (refund continuation adapter, dewee#1440), #113, #117, #118, #120, #121, #123–#127, K14 in #128, #130, #131 |
| d | Bound by an AGENTS.md invariant stated on the issue | #112, #113, #114, #117, #119, #123, #124, #125, #127, #131 |

## Capability ids (#111)

These ids are added to `FeatureId` (`packages/core/src/capabilities.ts:12`) and to `DEMO_CAPABILITIES` (`capabilities.ts:48`) as `dark` or `gated`. Relay method names are added later, by the relay integrator, to `CLIENT_METHODS` (`packages/core/src/protocol.ts:57`).

| Id | Issue |
| --- | --- |
| `tls-server-trust` | #112 (desktop only) |
| `apps-isolated` | #113 |
| `apps-community` | #117 |
| `apps-business` | #118 |
| `widget-refund` | #119 |
| `room-pins`, `room-widgets` | #120 |
| `apps-host` | #121 |
| `commands` | #122 |
| `channel-bridge` | #123 |
| `undo` | #124 |
| `approval-amend` | #125 |
| `task-pause`, `task-templates` | #126 |
| `work-metrics` | #127 |
| `knowledge-write`, `knowledge-drive` | #128 |
| `agent-admin` | #129 |
| `audit-export` | #130 |
| `approval-policy` | #131 |

Two issues need no id:
- `apps-dev-reload` (#114) is a build-time flag that is false in every release build.
- #115 and #116 are enabled by the native `app_view_origin` command from #85.

## Data flow (every kept feature)

1. Gateway operation (authority, tenant scope, audit).
2. Signed provisioning path.
3. CCP relay `/api/client/v1` (OAuth scope, child flag of `first_party_clients`, `Idempotency-Key`, error codes per dewee#3361).
4. Either the web BFF allowlist (cookie session), or the desktop typed host command (token in Rust).
5. Client adapter in `@dewee/core` (`CLIENT_METHODS` mapping, a parser built from real relay shapes).
6. A screen, gated by its capability id (#111) and the server advertisement (dewee#3366).

No step may be skipped or replaced by a generic proxy.

## Waves

The gates are explicit. A wave starts only when its listed blockers are merged into `dev`, in the client or in dewee.

| Wave | Repo | Items | Blocked by |
| --- | --- | --- | --- |
| U-A (running, not this plan) | dewee | #3366–#3370, #3373, #3374 (relay routes) | In flight with the routes agent |
| C-0 | client | #111 capability ids | Nothing; start now |
| U-B | dewee | #3371 (with the K03, K08 and C38 relay), #3372, #3375, #3381, #3382, #3387, #3389 | #3389: per domain, after that domain's U-A route merges. #3387: after #3370 and #3234 |
| C-1 | client | #112 (after #107); #113 and #114 (after #85 and #93); #115 and #116 (after #85 on Windows) | In-flight client PRs; for #113, also the U-C entry route |
| External | dewee | dewee#3232 (MCP conformance and Apps bridge, G5a #7) and dewee#3234 (attachments, G7 #10): owned by their own epics, not scheduled here | Their epics |
| U-C | dewee | dewee#3233 → #3390 → #2615; #3230 (pins, retract window, widget parts, room links); #3231 (acceptance and revert window); #1440 (amendment, cadence policy); #3328 (pause, templates, metrics); #2618 link; #2865 and #2757 spend dimensions; #3386 (after #3373); #3388 and #3395 (Google Calendar and Sheets connectors; they share the Google OAuth handoff with #3388) | Owner issues, each under its own claim; no claim taken here |
| C-2 | client | #119, #125, #126, #129 (after #102); #117, #118, #121 (after #93 and dewee#3233); #120, #122, #123, #124 (after dewee#3230 and #3231); #127, #128, #130, #131 | The U-B or U-C route each issue names |

Within C-2, each issue may land its UI first against the proposed contract, behind its dark flag and with fixtures marked `DEMO DATA`. It is wired to the relay when the route merges. Only the wired slice counts toward done.

## Lanes and file ownership (client)

No two parallel lanes edit the same file. The shared files below have exactly one owner at a time.

| Lane | Issues | Owns |
| --- | --- | --- |
| Core ids | #111 | `packages/core/src/capabilities.ts` (sole owner for C-0; afterwards it changes only through this lane) |
| Relay integrator | all wire-up slices | `packages/core/src/protocol.ts` (`CLIENT_METHODS`), `apps/web/src/bff/*` allowlist, desktop relay commands. Starts after #108 merges, because #108 owns `apps/web/src/bff/*`, `apps/web-worker/*` and `packages/app-core/src/index.ts` |
| Desktop isolation | #113, #114, #115, #116 | New `apps/desktop/src-tauri/src/app_view_scheme.rs` and per-OS `tauri.*.conf.json`, as handed over by #85. Runs after #85 and #93 in the same lane: no third isolation lane |
| Desktop trust | #112 | New TLS trust module in `apps/desktop/src-tauri/src/`, `screens/login/server-panel.tsx`. After #107 (and the #110 probe), which own `src-tauri/src/auth/*`, `lib.rs` and the login screens |
| Apps | #117, #118, #121 | `features/apps/**` except `panel/*` until #93 merges; `screens/app-store/**`; `shell/mini-app-dock.tsx`, `shell/dock-persistence.ts`. #117's onboarding part waits for #89 (`screens/onboarding`) |
| Rooms | #120, #123, #124 (send part) | `features/conversation/{room,room-header,room-sidebar}.tsx`, `features/conversation/widget-messages.ts`, `features/conversation/widgets/*` except `approval-card.tsx`, `screens/new-room/**`. Coordinates with the G3 room lanes (#5) |
| Composer and palette | #122 | `features/conversation/composer.tsx`, `shell/command-palette.tsx`. Takes the composer after the Rooms lane releases it |
| Work | #119, #125, #126, #124 (accept part), and the W18 tile of #127 | `features/work/**`, `features/conversation/widgets/approval-card.tsx`, `screens/{inbox,tasks,mcp-task}/**`. After #102, which owns these today |
| Admin | #127 (except its tasks-board tile), #128, #129, #130, #131 | `screens/{usage,knowledge,audit,members}/**`, `screens/settings/{index,settings-nav}.tsx` (it adds the nav entries for both Agent approvals and Trusted servers; #112 supplies only its own new section file), a new policy screen, `screens/shared/room-panel.tsx`. `screens/agents/**` waits for #102 |

**Home** (`screens/home/{index,home-cards}.tsx`) takes one issue at a time, in this order:
1. #117 (A24 suggested apps).
2. #118 (A22 calendar).
3. #127 (A21 accepted this week).

Each card is a new file, and only the registration line moves between owners.

Shared surfaces that collide with in-flight work:
- **Rooms and composer:** G3 lanes. The Composer and palette lane takes them in sequence.
- **Palette:** `shell/command-palette.tsx`.
- **Capabilities:** `capabilities.ts`, owned by #111.
- **Mini-app frame:** `features/apps/panel/*`, owned by #93 and #85.
- **Open PRs:**
  - #102: work, inbox, tasks, mcp-task and agents screens, `classify-error`.
  - #107 and #110: desktop auth host and login.
  - #108: web BFF, worker and `app-core/src/index.ts`.
  - #89: onboarding test.

## Risks

| Risk | Likelihood × impact | Mitigation |
| --- | --- | --- |
| A certificate trust bug lowers TLS for other hosts (#112) | Medium × high | Pin per origin; a test that other origins' TLS configuration is unchanged; security review |
| An isolated app escapes its frame (#113–#116) | Medium × high | Reuse the #85 and #93 escape probes per OS; Security QA before each platform is enabled |
| A refund widget is decided by the wrong person, or twice (#119) | Low × high | Use the server case only; idempotency; recheck at the side effect; reconcile unknown outcomes |
| An undo window has a client-side race (#124) | Medium × medium | The server owns the window; there is no client delay |
| Metrics are shown without a source (#127) | Medium × medium | Show the card as unavailable; a test that no estimate is computed |
| Upstream owner issues are slow or reshaped (U-C) | High × medium | The UI lands dark first; dependencies are tracked per issue; nothing ships as done |
| Collisions with in-flight PRs | High × low | The lane table above; rebase only when files overlap |

## Backwards compatibility

Nothing existing changes shape, so there are no data or API migrations in the client:
- New capability ids resolve to `gated` on servers that do not advertise them, so older servers keep today's behavior.
- Relay additions are new routes under new scopes. Existing sign-ins get `scope_required` until the person signs in again.
- Removing a non-goal from the PRD changes scope, not any shipped contract.

Upstream migrations follow dewee's PG and SQLite rules, per owner issue.

## Rollback

Every slice ships dark. To roll back, turn off the client capability id or the server child flag; the kill switch wins. Then revert the PR. Docs-only changes revert cleanly. Upstream rollback follows dewee's PG and SQLite migration rules within each owner issue.

## Test matrix

| Level | Covers |
| --- | --- |
| Unit | Parsers built from real relay shapes; capability resolution; the invariant per issue |
| Integration | Each feature with the flag off, denied, pending, revoked, unknown outcome and reconnect, on both hosts' adapters |
| End to end | One journey per issue on web/PWA and desktop against a test workspace; escape probes for #113–#116 on real WebViews; #112 against a private-CA server |

## Owner decisions (2026-12-02)

Both open questions are answered and recorded under D23 in DECISIONS.md.

1. **Board 28 headline (#127):** "Dùng câu trung tính (Recommended)". The headline is a neutral line that matches current pricing: one license per workspace, with model costs paid through the customer's own provider. It changes when the pricing changes.
2. **Official business apps (#118):** "Google Calendar + Sheets". The calendar uses Google Calendar; stock and orders use Google Sheets. The upstream connectors and typed operations are dewee#3395, filed because none existed. #118 waits for #3395 in U-C. Other sources come later.

## Assumptions

- **U20 (#131).** The agent approval policy is a workspace page with an admin ceiling; a room can only narrow it.
- **Z09 (#124).** Undo send is a server retract inside the window, not a delayed send.
