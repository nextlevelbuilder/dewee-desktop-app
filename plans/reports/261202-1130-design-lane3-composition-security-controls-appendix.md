# Lane 3 security controls: appendix

> **Design only.** This is the companion to `261202-1130-design-lane3-composition-security-controls.md` ("the note"). Nothing is implemented. Names not fixed on the upstream Gateway contract are proposals, and every number is a proposal until staging.

Date: 2026-12-02 (Asia/Saigon). Client issue #151; Gateway contract: tracked upstream.

## A. Re-QA resolutions

Each row says where the control now lives, how it fails, and the test that proves it.

### A.1 Round 2

The round-2 re-QA reviewed the note at `e54ce8b` and found 2 BLOCKER, 9 SHOULD and 3 NIT findings.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R2-B1 time-of-check/time-of-use | Component `revision` plus a per-path data version, both carried in the action. A Gateway-assigned row key for list rows. Pending typed writes applied atomically inside the action transaction. Only the versions of the paths the binding reads are checked (note §2) | Gateway contract; host | `EFFECT_DENIED` `stale` with current versions; re-render and dwell | Agent edits a source after render; list reordered; type-then-click within the rate cap; unrelated streaming does not make the click stale (B8) |
| R2-B2 containers and lane 4 | The strictest descendant label applies to `/` and parent bindings. Lane-3 surfaces accept no lane-4 reader or writer (decided for beta; recorded on the upstream Gateway contract) (note §2, rules 2 and 4) | Gateway contract | Context denied; attach refused `lane4_not_allowed` | Parent of a `viewer_read` leaf denied; lane-4 attach refused (B2) |
| R2-S1 gating | Wired in §B: the upstream author-kind issue is a flag prerequisite, and the upstream attachment pipeline is a compile-time refusal | Gateway (capability, compile) | The capability cannot be enabled; `mediaPlay` refused | §B tests |
| R2-S2 labels and expressions | Unknown labels and other principals' `user_input` are denied; every accumulated ref must be covered; effect arguments are literals or direct `@path` only (note §2, rule 3) | Gateway contract | Denied or compile error | B2 tests |
| R2-S3 occlusion | Dwell after an update the control reads (narrowed from surface-wide in round 3, R3-S4); dwell after entering the viewport; pointer-down box compared with the box 500 ms earlier, which catches a sibling inserted above; lane-4 views in a separate window (#158 default), never over or next to a lane-3 surface (B8) | Host | Click dropped and counted | B8 tests |
| R2-S4 `navOpen` exfiltration | A URL whose data-bound part carries `viewer_read` or `shared_by` is refused (S3) | Gateway; host | `nav_refused` | S3 test |
| R2-S5 key retention | Keys are kept for the reconcile window; an expired key reconciles first and never re-executes (S1) | Gateway | Reconcile result, no second run | S1 test |
| R2-S6 denylist freshness | Signed with the catalog key under purpose `denylist`, with a monotonic sequence and an expiry; rollback refused; effects disabled while expired; the Gateway checks at each effect (S6) | Signed catalog; host; Gateway | Older list refused; effects off | S6 test |
| R2-S7 review scope | A workspace `reviewScope` must equal the current workspace (S6) | Host; Gateway | Treated as unsigned | S6 test |
| R2-S8 frozen surfaces | `textFallback` reaches a new member only if the history policy grants that history (S10) | Gateway | Nothing served | S10 test |
| R2-S9 run visibility | The upstream timeline read-scope issue, or proof of owner-only DM timelines, gates enabling the flag (§B; a release gate since R3-N1). The upstream transcript read-scope issue is wired in round 3 (R3-S5) | Gateway (capability); release gate | The capability cannot be enabled | §B tests |
| R2-N1 decisions on the upstream Gateway contract | Recorded on the upstream Gateway contract on 2026-12-02 (composition-publishing key, `navOpen` list, lane-4 isolation, dependencies) | — | — | — |
| R2-N2 `sendDataModel` | The U1 record on the upstream Gateway contract is corrected: `sendDataModel` is rejected outright and is never consentable (note B1) | — | — | — |
| R2-N3 paste | Documented as accepted residual risk (note §2) | — | — | — |

### A.2 Round 3

The round-3 re-QA reviewed the note and this appendix at `0c3a333` and found no BLOCKER, 8 SHOULD and 3 NIT findings. Gate 4 closed for the personal-DM beta scope only. R3-S2, S3, S5, S6 and S8 fail open if skipped, so they are conditions of closure and are recorded in the upstream Gateway contract with this revision. R3-S1 and S4 affect availability only, and R3-S7 is a #158 spike check.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R3-S1 self-stale typed input | Versions and base versions are checked before the pending writes are applied; the version changes those writes cause are not checked again; `stale` rolls back the whole transaction; the host keeps the typed text and rebases it (note §2, steps 2–3) | Gateway; host | `stale`, typed text kept | Type into a source field and click: runs; text survives an agent-caused `stale` (B8) |
| R3-S2 atomicity | One surface sequence lock held across check, apply and capture, taken by every model write too, or one compare-and-set; the effect runs after commit on the captured record (note §2, steps 1, 4, 5) | Gateway | `stale` | Agent write races the action: `stale` or the pre-write value, never a mix (B8) |
| R3-S3 confirm and resume | The captured record is stored with a single-use confirmation bound to its value digest; at resume the Gateway rechecks revision, digest, row and source versions under the lock, then runs exactly the captured values or returns `stale`; it never re-reads (note §2; S1) | Gateway | `stale`; second Allow refused | Agent writes a source between prompt and Allow, for B5, `navOpen` and share (B5; S1) |
| R3-S4 starvation | Dwell scoped to the control, its ancestor chain and the values it reads; box check kept; renders coalesced to 2 per second; a deep-equal item with the same catalog item key keeps its row id and row-relative versions; "This content keeps changing" after 3 consecutive `stale` results (note §2; B8) | Host; Gateway | `stale` only when a read value changed | `live` ticker; append to a 50-row keyed list; 3 consecutive `stale` (B8) |
| R3-S5 transcript | Lane-3 `toolCall` runs outside any agent run; its result lands only in the clicker's personal scope, never enters a transcript or agent context, and its tool events are metadata only; the upstream transcript read-scope issue is wired in §B (note B4). The round-3 label `viewer_read:{tool ref}` was replaced in round 4 (R4-B1) | Gateway | Context denied | Result absent from transcript, context and tool-event content (B4); release check `lane3-toolcall-outside-run` (§B) |
| R3-S6 version reuse | One monotonic sequence per surface for the revision, every data version and every row id; a delete takes a new value (note §2) | Gateway | `stale` | Delete `/x`, rewrite, click with the old version (B8) |
| R3-S7 lane-4 windows | Never transparent, never always-on-top; lane-3 input ignored while the main window is inactive or a lane-4 window intersects the surface; transparent-pixel click-through is a #158 spike check (note B8; §B) | Host; #158 spike | Input ignored | Inactive main window; intersecting lane-4 view (B8) |
| R3-S8 fixtures and nesting | Fixtures for an unknown label, another principal's `user_input`, an expression in an effect argument and an intersecting lane-4 view; actionable controls refused inside nested templates until a row key path is specified (note §2; B1; B2; B8) | Gateway; host | Denied or compile error | B1, B2 and B8 tests |
| R3-N1 release gate | The owner-only proof is release check `lane3-dm-run-visibility`, a gate on the owner's flag-enable approval, not a runtime flag prerequisite (§B) | Release gate | Flag not enabled | Release check recorded in `plans/EVIDENCE.md` |
| R3-N2 air-gapped denylist | Recorded for the gate-6 docs PR (§E) | — | — | — |
| R3-N3 reconcile window | 24 hours, proposed (note S1) | Gateway | — | S1 retry after 24 hours |

### A.3 Round 4

The round-4 delta reviewed `0c3a333..e144c02` and found 2 BLOCKER, 1 SHOULD and 2 NIT findings. It approved no SHA.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R4-B1 tool results reaching the agent | Decision U3 (option b): in beta a lane-3 `toolCall` result never reaches the agent in any form. It is labelled `viewer_only:{ref}`, the strictest label, which B2 always denies and which sticks through edits, copies, containers and shares; the compiler refuses a binding that sends a `toolCall` target path to the agent; `query` and `live` results over a search or a set of resources get the same label. The per-call check (option a) is a post-beta design item (§E), not an active path (note U3, §2, B2, B4, S3) | Gateway | Compile error, or context denied | Agent holds the tool but not the resource; the result reaches context through an edit, a copy, a parent binding or a share: denied (B4) |
| R4-B2 typed writes in lists | A pending write inside a list template carries `{listPath, rowId, relativePath, value, baseVersion}`, never an index; the Gateway resolves the row by id under the lock; a missing row returns `stale` (note §2) | Gateway; host | `stale` | Row inserted at the top while a typed write in row B is pending: lands in B or `stale`, never in a neighbour (B8) |
| R4-S1 coalesced paint | Every version the host sends comes from its last committed paint; the dwell starts when the change is painted (note §2, B8) | Host | `stale`; dwell | Update to a source path received but not painted, then a click: `stale` (B8) |
| R4-N1 evidence rows | `lane3-dm-run-visibility` and `lane3-toolcall-outside-run` added to `plans/EVIDENCE.md` as NOT TESTED | Release gate | Flag not approved | — |
| R4-N2 the upstream Gateway contract, item 3 | A correcting comment on the upstream Gateway contract states the U3 beta rule; the release-check names are in §B | — | — | — |

### A.4 Round 5

The round-5 delta reviewed `e144c02..7ca627b` and found 1 BLOCKER, 1 SHOULD and 1 NIT. It approved no SHA.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R5-B1 action-line label | The action line includes the visible label only when every source of it is a literal, `agent` or the clicker's own `user_input`; otherwise it says "pressed a control" (note B3). `lane3-toolcall-outside-run` covers the action line (`plans/EVIDENCE.md`) | Gateway | Label omitted | Row buttons titled from `toolCall` results: the line holds no title (B3) |
| R5-S1 data-bound options and defaults | A value picked from data-bound options, or a default prefilled from data, keeps its sources' joined labels and is never `user_input`; core catalog v1 has no data-bound picker options, and the compiler refuses an `@path` there (note §2, rule 1) | Gateway (compile; labels) | Compile error, or context denied | Picker bound to a `toolCall` result fails compile; a prefilled `viewer_only` input sends nothing to the agent (B2) |
| R5-N1 paste in U3 | U3 names clipboard paste as the one accepted exception (note U3, §2) | — | — | — |

### A.5 Round 6

The round-6 delta approved `a465d42` on 2026-12-02 with one SHOULD, and gate 4 closed for personal-DM beta.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R6-S1 renderer errors | An A2UI `error` from the renderer reaches the agent with only its code, `surfaceId`, `componentId` and path; the Gateway drops any free text and every other field (note B1) | Gateway (message routing) | Fields dropped | A renderer `error` carrying a `viewer_only` value in its message or an extra field: the agent channel receives none of it (B1) |

## B. Dependencies, wired

Each dependency is enforced, not left as a note. A **flag prerequisite** is checked by the Gateway: it refuses to enable the lane-3 capability in any tenant until the dependency is deployed (the check is a proposal for the upstream Gateway contract). A **release check** is a test the Gateway cannot observe at runtime. It must pass on staging and be recorded in `plans/EVIDENCE.md`, with an independent reviewer, before the owner approves enabling the flag anywhere. Both lane-3 release checks have rows there, marked NOT TESTED. Release-check names are proposals.

| Dependency | Gates | Wiring |
| --- | --- | --- |
| Upstream: a non-user author kind | B3, S5 | Flag prerequisite. |
| Upstream: the attachment pipeline | S4 | Compile-time refusal: until it is deployed, the compiler refuses `mediaPlay` and the media widget with reason `media_unavailable`. Lane 3 can ship without media. |
| Upstream: run timeline read scope and tool-event visibility | Run visibility of B2-compiled action context, which enters runs | Release gate, satisfied by either path: the upstream timeline read-scope fix deployed, or release check `lane3-dm-run-visibility` recorded, proving that lane-3 DM run timelines and tool events are visible only to the run's owner, with metadata only on the tenant-admin bypass. The Gateway cannot observe the second path, so this gates the owner's approval to enable the flag, not a runtime check. |
| Upstream: run transcript read scope | Shared rooms | Flag prerequisite for shared-room lane 3. It is not a beta prerequisite, because in beta a lane-3 `toolCall` result never reaches the agent in any form (note U3, B4), so a personal-DM transcript holds only B2-compiled context. That statement is proved by release check `lane3-toolcall-outside-run`. If it cannot be proved, or the Gateway cannot run a lane-3 `toolCall` outside a run, the upstream transcript read-scope issue becomes a beta flag prerequisite too. |
| #158, lane-4 egress isolation | Any lane-4 participation | Lane-3 surfaces refuse every lane-4 reader and writer in beta (note §2, rule 4), so lane 3 does not wait on #158. The #158 spike must check that lane-4 windows are never transparent or always-on-top, and whether fully transparent pixels of a layered window pass clicks through on Windows (note B8). |
| Upstream: the Gateway contract | Everything on the Gateway side | Owns the contract work. The round-3 conditions are recorded there with this revision; no implementation issue is opened before that. |

*Tests:*
- Enabling the capability with the upstream author-kind fix missing fails with a named prerequisite.
- `lane3-dm-run-visibility` and `lane3-toolcall-outside-run` each have a staging run recorded in `plans/EVIDENCE.md` before the owner approves enabling the flag.
- Enabling shared-room lane 3 with the upstream transcript read-scope issue unresolved fails with a named prerequisite.
- A composition with `mediaPlay` or a media widget fails compile until the upstream attachment pipeline is deployed.
- An admin, or another member, cannot read a DM run's lane-3 context, and no run transcript, timeline or tool event holds a lane-3 `toolCall` result.

## C. NITs

- **N1.** The PRD text ("snapshot or patch", dotted names) is fixed in the gate-6 docs PR (§E).
- **N2.** The contract and fixtures pin A2UI `9319ced`.
- **N3.** The tool digest is its own argument: `toolCall{name, digest, arguments}`, with proposed argument names.
- **N4.** The landing table is in note B4.
- **R2-N1 to R2-N3.** See §A.1.
- **R3-N1 to R3-N3.** See §A.2: the release check is named in §B, the air-gapped denylist goes to §E, and the reconcile window is proposed in note S1.

## D. Flags, rollback, order and test layers

- **Flags.** Lane 3 ships dark behind its own capability flag. The capability-id lane proposes the id; none exists today. The parent chain runs through the Apps host and the §B prerequisites, the kill switch wins at every level, and a tenant may only narrow. The Gateway enforces DM-only, not the client.
- **Rollback.** Turning the flag or the kill switch off stops effects at the next recheck (S1), and every surface renders as `textFallback`. Compiled bindings, versions and data follow room retention. Denylisting a catalog or composition digest is the targeted rollback.
- **Order and ownership.**
  - The Gateway half (compile, envelope, versions, effect engine, scopes, grants, publish) belongs to the upstream Gateway contract, or to issues opened there after gate 4 closes.
  - The host half belongs to a future core-catalog renderer lane in app-core.
  - Gate 4 is scoped to personal-DM beta and waits on a delta check of the round-4 and round-5 fixes (§A.3, §A.4). Neither half opens an implementation issue until that check passes and the round-3 to round-5 conditions are recorded in the upstream Gateway contract. Shared rooms wait for a separate independent re-QA.
- **Test layers.**
  - Unit: compiler fixtures and the host renderer.
  - Integration: both hosts against clearly marked Gateway fakes.
  - Gateway: denial, revocation, version and concurrency paths, including an agent write racing an action and a write between prompt and Allow.
  - End to end: a personal DM on web/PWA and on desktop WebView2, WKWebView and WebKitGTK.

  None of these tests has been run; they are specified only.

## E. Follow-up docs change (gate-6 docs PR; not in this PR)

- **PRD "Beta DONE (option A)".** Lane 3 is personal-DM-only in beta. Shared rooms follow an independent re-QA.
- **D23 amendment.** It gains a fifth reversible point: lane 3 is DM-only in beta, and agent writes to its own surface are output (U1).
- **PRD "always allow this tool in this app".** It becomes "always allow this control", keyed on the binding digest (B5).
- **Signing keys.** The PRD names the split (U2), including the separate Dewee composition-publishing key.
- **Lane-4 data model.** PRD l.113-115 (lane-4 widgets joining the model) gains "not for lane-3 surfaces in beta" (note §2, rule 4).
- **Limits and delays.** Final values for every limit and delay (S2, B8, B10, S4, the S1 reconcile window and the §2 "keeps changing" threshold) come from staging measurements. Until then, each stays a proposal.
- **Post-beta design item: tool results to the agent.** Not an active path (note U3). A later design may let a `toolCall` result reach the agent under a per-call label `{tool ref, definition digest, argument digest}`. "Covered" would mean the Gateway authorizes that exact call under the agent's own effective authority at action time (requester ∩ agent delegation ∩ resource ACL ∩ policy), checking the call without executing it. A tool with no per-call policy evaluation is denied by default. It needs its own independent re-QA.
- **Air-gapped self-hosted deployments (R28).** Effects stay off while the host's denylist is expired (note S6). On a deployment with no route to Dewee, that disables lane-3 effects unless an operator can import a signed denylist. The docs must say so and describe the import path: the list is verified with the catalog key under purpose `denylist`, and the same monotonic-sequence and expiry rules apply.
- **N1.** "Snapshot or patch" becomes `updateDataModel` path and value, and the dotted effect names become the names in the upstream Gateway contract.
