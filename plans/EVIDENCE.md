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
| Lane-3 release check `lane3-dm-run-visibility` (proposal) | #151 / Dewee #3435 | NOT TESTED (not run) | Lane-3 personal-DM run timelines and tool events are visible only to the run's owner, metadata only on the tenant-admin bypass. Alternative to Dewee #3435 being deployed. It gates the owner's approval to enable the lane-3 flag; it is not a runtime check |
| Lane-3 release check `lane3-toolcall-outside-run` (proposal) | #151 / Dewee #3439 | NOT TESTED (not run) | A lane-3 `toolCall` runs outside any agent run, and its result never reaches the agent in any form: transcript, agent context, action context, the action line or tool-event content. If it fails, Dewee #3439 becomes a beta flag prerequisite. Gates the owner's approval to enable the lane-3 flag |

For each gate: exact scenario/user/role/scope (synthetic IDs only), pinned Dewee client/Dewee SHA, OS/edition/transport and capability versions, build digest, test commands/results, denied/retry/revoke/recovery evidence, authorized trace reference, limitations, independent reviewer and owner decision. Use PASS only if acceptance demonstrated on actual required environment; FAIL when tested and unmet; BLOCKED with exact dependency and next action; NOT TESTED otherwise. Mock-only evidence never passes real integration gate. Security/privilege denial, no acknowledged-message loss within declared fault model, no false advertised compatibility and rollback are required where applicable. Record actual accepted slices per day, review pass, retry and blocked elapsed time, not human hours. No production actions without explicit approval.
