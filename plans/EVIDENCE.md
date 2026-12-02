# Milestone evidence ledger

For UX/AX evidence, consult [proposed standards](../docs/UX-AX-STANDARDS.md): record reference device/network, actual interaction timings, novice and agent journey outcomes, permission/recovery behavior and review. Proposed numerical budgets require calibration; do not report PASS based on mock UI or unexecuted tests.

Initial status: NOT TESTED for all gates. G0–G7 shared scope requires web/PWA and desktop evidence, including cross-host session/state sync and capability matrix; G6 remains independent. Record browser/OS/build, PWA install/notification/deep-link/offline/update and security evidence. Planning/issue creation is not implementation evidence. This ledger is updated by implementing and independent reviewing agents per merged slice; record reproducible artifacts in PRs and links here. Never publish secrets, customer data, private logs or credentials.

| Gate | Issue | Status | Commit/build, environment, fixture versions, commands/results, trace and review |
|---|---|---|---|
| G0 | #2 | NOT TESTED | — |
| G1 | #3 | NOT TESTED | — |
| G2 | #4 | NOT TESTED | — |
| G3 | #5 | NOT TESTED | — |
| G4 | #6 | NOT TESTED | — |
| G5a | #7 | NOT TESTED | — |
| G5b | #8 | NOT TESTED | — |
| G6 | #9 | NOT TESTED (independent) | — |
| G7 | #10 | NOT TESTED | — |
| CU-P0 | #15 | NOT TESTED | Technology comparison, physical three-OS evidence and owner dependency decision |
| CU-P1 foundation | #16 / Dewee #3258 | NOT TESTED | Broker, grants, governance, browser/file and offline stop |
| CU-P1 collaborative | #17 | NOT TESTED | Background isolation and adaptive concurrency |
| CU-P2 | #18 | NOT TESTED | Explicit foreground grant, takeover and cleanup |
| CU-P3 | #19 / Dewee #3259 | NOT TESTED | Isolation, lifecycle, infrastructure/budget acceptance |
| Mini-app views, desktop (Windows) | #85 / #93 | BLOCKED (merge order #133 then this PR; third-party views blocked on #158) | `dewee-app` scheme serving `contracts/app-view/proxy.html` on its exact origin only; Windows host `frame-src` names only that origin; top-level loads of the scheme refused, and a Rust test fails if `lib.rs` stops installing that guard. Capability tests cover every capability source. WebView2 escape test (`tests/e2e/desktop-escape/run.mjs`), run by `ci.yml` as the path-filtered `escape` job that `ci-ok` needs, and weekly: hosted runner, WebView2 157.0.4341.60, CI run 46803905996: 45 passed, 4 known gaps, 0 failed. It includes a positive control for the keyed postMessage transport, which also shows the frames hold a usable invoke key, and the app's own demo panel rendering its view through the proxy. Local Windows 11, WebView2 158.0.4370.45, at an earlier head: 44/44 with the browser control. Known gaps (#158): WebRTC (STUN) and `<link rel=preconnect>` reach the network from the view and the proxy; CSP `webrtc 'block'` is not honoured. `apps-isolated` and `apps-community` stay dark until #158 closes. Not tested: macOS and Linux (off). Full table in the PR. |

For each gate: exact scenario/user/role/scope (synthetic IDs only), pinned Dewee client/Dewee SHA, OS/edition/transport and capability versions, build digest, test commands/results, denied/retry/revoke/recovery evidence, authorized trace reference, limitations, independent reviewer and owner decision. Use PASS only if acceptance demonstrated on actual required environment; FAIL when tested and unmet; BLOCKED with exact dependency and next action; NOT TESTED otherwise. Mock-only evidence never passes real integration gate. Security/privilege denial, no acknowledged-message loss within declared fault model, no false advertised compatibility and rollback are required where applicable. Record actual accepted slices per day, review pass, retry and blocked elapsed time, not human hours. No production actions without explicit approval.
