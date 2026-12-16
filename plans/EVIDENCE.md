# Milestone evidence ledger

For UX/AX evidence, consult [proposed standards](../docs/UX-AX-STANDARDS.md): record reference device/network, actual interaction timings, novice and agent journey outcomes, permission/recovery behavior and review. Proposed numerical budgets require calibration; do not report PASS based on mock UI or unexecuted tests.

Initial status: NOT TESTED for all gates. G0–G7 shared scope requires web/PWA and desktop evidence, including cross-host session/state sync and capability matrix; G6 remains independent. Record browser/OS/build, PWA install/notification/deep-link/offline/update and security evidence. Planning/issue creation is not implementation evidence. This ledger is updated by implementing and independent reviewing agents per merged slice; record reproducible artifacts in PRs and links here. Never publish secrets, customer data, private logs or credentials.

| Gate | Issue | Status | Commit/build, environment, fixture versions, commands/results, trace and review |
|---|---|---|---|
| G0 | #2 | NOT TESTED | — |
| G1 | #3 | BLOCKED (web staging smoke steps 1–6 passed, step 7 unconfirmed, step 8 not run; desktop not tested) | Web/PWA, staging.chat.dewee.sh beta v0.1.0-beta.110 (dev e69243a), Chrome on Windows 11, a synthetic owner account, 2026-12-13 (#188). Sign-in through SSO with no consent screen; workspace, agent and chat: `POST /bff/api/workspaces/{ws}/chat/stream` 200, the agent streamed its reply and history reloads. Step 6 sign-out: `POST /bff/auth/logout` answered 200 `{"signedOut":true,"revoked":true}`, the app returned to `/login`, then `/bff/session` reported `session: null` and `GET /bff/api/workspaces` answered 401. Step 7 trace: the run has a CCP trace (channel `app`, name `app chat super-agent`, status completed), but trace tags are not exposed by the dashboards or their API, so the `client:dewee_chat_web` tag the Gateway sets for first-party clients cannot be confirmed from the dashboards. The client sign-in audit events are user-scoped and do not appear in the workspace activity. Step 8 upstream kill switch: not run; it needs an operator flag change on staging with owner approval. Desktop G1 journey: not tested. Next action: expose trace tags in CCP, and get owner approval for the staging kill-switch run. Reviewer: independent QA on #371; owner decision: pending. |
| G2 | #4 | NOT TESTED | — |
| G3 | #5 | NOT TESTED | — |
| G4 | #6 | NOT TESTED | — |
| G5a | #7 | NOT TESTED | — |
| G5b | #8 | NOT TESTED | — |
| G6 | #9 | NOT TESTED (independent) | — |
| G7 | #10 | NOT TESTED | — |
| CU-P0 | #15 | NOT TESTED | Technology comparison, physical three-OS evidence and owner dependency decision |
| CU-P1 foundation | #16 / an upstream request | NOT TESTED | Broker, grants, governance, browser/file and offline stop |
| CU-P1 collaborative | #17 | NOT TESTED | Background isolation and adaptive concurrency |
| CU-P2 | #18 | NOT TESTED | Explicit foreground grant, takeover and cleanup |
| CU-P3 | #19 / an upstream request | NOT TESTED | Isolation, lifecycle, infrastructure/budget acceptance |
| Lane-3 release check `lane3-dm-run-visibility` (proposal) | #151 / an upstream request | NOT TESTED (not run) | Lane-3 personal-DM run timelines and tool events are visible only to the run's owner, metadata only on the tenant-admin bypass. Alternative to the upstream timeline read-scope fix being deployed. It gates the owner's approval to enable the lane-3 flag; it is not a runtime check |
| Lane-3 release check `lane3-toolcall-outside-run` (proposal) | #151 / an upstream request | NOT TESTED (not run) | A lane-3 `toolCall` runs outside any agent run, and its result never reaches the agent in any form: transcript, agent context, action context, the action line or tool-event content. If it fails, the upstream transcript read-scope issue becomes a beta flag prerequisite. Gates the owner's approval to enable the lane-3 flag |
| Mini-app views, desktop (Windows) | #85 / #93 | BLOCKED (third-party and untrusted views wait on #158; the bundled demo sample passes the WebView2 escape test) | `dewee-app` scheme serving `contracts/app-view/proxy.html` (#133, merged as cbaebb6) on its exact origin only; Windows host `frame-src` names only that origin; top-level loads of the scheme refused, and a Rust test fails if `lib.rs` stops installing that guard. Capability tests cover every capability source. WebView2 escape test (`tests/e2e/desktop-escape/run.mjs`), run by `ci.yml` as the path-filtered `escape` job that `ci-ok` needs: hosted runner, WebView2 157.0.4341.60, CI run 46813866646 (head 8e2f6aa merged into cbaebb6): 45 passed, 4 known gaps, 0 failed; later runs are listed in the PR. It includes a positive control for the keyed postMessage transport, which also shows the frames hold a usable invoke key, and the app's own demo panel rendering its view through the proxy. The navigation checks count HTTP requests, not connections. Local Windows 11, WebView2 158.0.4370.45, at an earlier head: 44/44 with the browser control. Those runs reported WebRTC (STUN) and `<link rel=preconnect>` from the view and the proxy as known gaps (#158). With #158's view window (views only in a separate window with its own WebView2 environment behind a deny-all egress proxy, WebRTC UDP limited to it, and an isolation check before each view; the main window frames nothing), the test opens views through that window and checks those channels as ordinary checks. Local Windows 11, WebView2 159.0.4402.55, on the #158 branch: 61/61. Each channel has its own sink and counts as closed only where the main page's own attempt reached it: STUN, TURN over UDP, TURN over TCP and preconnect reached nothing from the view, the proxy or the view window's own page (main-page control: 4, 8, 1 and 1). dns-prefetch, prefetch, preload, modulepreload and WebTransport had no working main-page control, so the run proves nothing about them. Two opens at once left one isolated window for the later one; with WEBVIEW2_USER_DATA_FOLDER set the view window did not open, and WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS was merged by this runtime and the window stayed isolated. The demo panel rendered its view in the view window with nothing framed in the main page. Not run with the browser control. Not tested there: IPv6 and public-address sinks, DNS for STUN host names. `apps-isolated` and `apps-community` stay dark until the gate's independent QA. The weekly re-run starts only once `desktop-escape.yml` is on `main`. Not tested: macOS and Linux (off). Full table in the PR. |

For each gate: exact scenario/user/role/scope (synthetic IDs only), pinned Dewee client/Dewee SHA, OS/edition/transport and capability versions, build digest, test commands/results, denied/retry/revoke/recovery evidence, authorized trace reference, limitations, independent reviewer and owner decision. Use PASS only if acceptance demonstrated on actual required environment; FAIL when tested and unmet; BLOCKED with exact dependency and next action; NOT TESTED otherwise. Mock-only evidence never passes real integration gate. Security/privilege denial, no acknowledged-message loss within declared fault model, no false advertised compatibility and rollback are required where applicable. Record actual accepted slices per day, review pass, retry and blocked elapsed time, not human hours. No production actions without explicit approval.

| Independent capability | Issue | Status |
|---|---|---|
| I0 typed composer | #122 | NOT TESTED |
| I1 media/speech | #213 | NOT TESTED |
| L0–L6 / D3 / E3 | #214 | NOT TESTED |

See [multimodal design](../docs/MULTIMODAL-LIVE-WORKSPACE.md). No change to previously recorded gate evidence.

## Independent Adaptive Intelligence evidence (post-MVP)

| Slice | Owner | Status |
|---|---|---|
| V1 protected interaction / suggestions | #343 + existing composer/timeline owners | NOT TESTED |
| V3/V5 execution target journey | #344 | NOT TESTED |
| V0/V2/V4/V6/V7 contracts/outcomes | #342 + owning Gateway issues | NOT TESTED |

[Design and gates](../docs/ADAPTIVE-INTELLIGENCE.md). No existing acceptance status changed.
