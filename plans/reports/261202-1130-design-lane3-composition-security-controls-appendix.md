# Lane 3 security controls: appendix

> **Design only.** This is the companion to `261202-1130-design-lane3-composition-security-controls.md` ("the note"). Nothing is implemented. Names not fixed on dewee#3419 are proposals, and every number is a proposal until staging.

Date: 2026-12-02 (Asia/Saigon). Client issue #151; Gateway issue dewee#3419.

## A. Round-2 re-QA resolutions

The round-2 re-QA reviewed the note at `e54ce8b` and found 2 BLOCKER, 9 SHOULD and 3 NIT findings. Each row says where the control now lives, how it fails, and the test that proves it.

| Finding | Resolution | Enforced at | Denial | Test |
| --- | --- | --- | --- | --- |
| R2-B1 time-of-check/time-of-use | Component `revision` plus a per-path data version, both carried in the action. A Gateway-assigned row key for list rows. Pending typed writes applied atomically inside the action transaction. Only the versions of the paths the binding reads are checked (note §2) | Gateway contract; host | `EFFECT_DENIED` `stale` with current versions; re-render and dwell | Agent edits a source after render; list reordered; type-then-click within the rate cap; unrelated streaming does not make the click stale (B8) |
| R2-B2 containers and lane 4 | The strictest descendant label applies to `/` and parent bindings. Lane-3 surfaces accept no lane-4 reader or writer (decided for beta; recorded on dewee#3419) (note §2, rules 2 and 4) | Gateway contract | Context denied; attach refused `lane4_not_allowed` | Parent of a `viewer_read` leaf denied; lane-4 attach refused (B2) |
| R2-S1 gating | Wired in §B: dewee#3434 is a flag prerequisite, and dewee#3234 is a compile-time refusal | Gateway (capability, compile) | The capability cannot be enabled; `mediaPlay` refused | §B tests |
| R2-S2 labels and expressions | Unknown labels and other principals' `user_input` are denied; every accumulated ref must be covered; effect arguments are literals or direct `@path` only (note §2, rule 3) | Gateway contract | Denied or compile error | B2 tests |
| R2-S3 occlusion | Surface-wide dwell after any render-affecting update; dwell after entering the viewport; pointer-down box compared with the box 500 ms earlier; lane-4 views in a separate window (#158 default), never over or next to a lane-3 surface (B8) | Host | Click dropped and counted | B8 tests |
| R2-S4 `navOpen` exfiltration | A URL whose data-bound part carries `viewer_read` or `shared_by` is refused (S3) | Gateway; host | `nav_refused` | S3 test |
| R2-S5 key retention | Keys are kept for the reconcile window; an expired key reconciles first and never re-executes (S1) | Gateway | Reconcile result, no second run | S1 test |
| R2-S6 denylist freshness | Signed with the catalog key under purpose `denylist`, with a monotonic sequence and an expiry; rollback refused; effects disabled while expired; the Gateway checks at each effect (S6) | Signed catalog; host; Gateway | Older list refused; effects off | S6 test |
| R2-S7 review scope | A workspace `reviewScope` must equal the current workspace (S6) | Host; Gateway | Treated as unsigned | S6 test |
| R2-S8 frozen surfaces | `textFallback` reaches a new member only if the history policy grants that history (S10) | Gateway | Nothing served | S10 test |
| R2-S9 run visibility | dewee#3435, or proof of owner-only DM timelines, is a flag prerequisite (§B) | Gateway (capability) | The capability cannot be enabled | §B tests |
| R2-N1 decisions on #3419 | Recorded on dewee#3419 on 2026-12-02 (composition-publishing key, `navOpen` list, lane-4 isolation, dependencies) | — | — | — |
| R2-N2 `sendDataModel` | The U1 record on dewee#3419 is corrected: `sendDataModel` is rejected outright and is never consentable (note B1) | — | — | — |
| R2-N3 paste | Documented as accepted residual risk (note §2) | — | — | — |

## B. Dependencies, wired

Each dependency is enforced by the Gateway, not left as a note. The capability prerequisite check is a proposal for dewee#3419.

- **dewee#3434** (a non-user author kind) gates B3 and S5. It is a **flag prerequisite**: the Gateway refuses to enable the lane-3 capability in any tenant until the kind is deployed.
- **dewee#3234** (the attachment pipeline) gates S4. Until it is deployed, the **compiler refuses** `mediaPlay` and the media widget with reason `media_unavailable`. Lane 3 can ship without media.
- **dewee#3435** (run timeline read scope and tool-event visibility) gates the run-visibility rule. It is a **flag prerequisite**, satisfied either when dewee#3435 is resolved, or when a Gateway test proves that lane-3 DM run timelines and tool events are visible only to the run's owner, with metadata only on the tenant-admin bypass. Lane-3 context and `toolCall` results enter runs, so this must hold first.
- **#158** (lane-4 egress isolation) gates any lane-4 participation. Lane-3 surfaces refuse every lane-4 reader and writer in beta (note §2, rule 4), so lane 3 does not wait on #158.
- **dewee#3419** owns the Gateway contract work. No implementation issue is opened until gate 4 closes.

*Tests:*
- Enabling the capability with dewee#3434 or the dewee#3435 condition missing fails, with a named prerequisite.
- A composition with `mediaPlay` or a media widget fails compile before dewee#3234.
- An admin, or another member, cannot read a DM run's lane-3 context or results.

## C. NITs

- **N1.** The PRD text ("snapshot or patch", dotted names) is fixed in the gate-6 docs PR (§E).
- **N2.** The contract and fixtures pin A2UI `9319ced`.
- **N3.** The tool digest is its own argument: `toolCall{name, digest, arguments}`, with proposed argument names.
- **N4.** The landing table is in note B4.
- **R2-N1 to R2-N3.** See §A.

## D. Flags, rollback, order and test layers

- **Flags.** Lane 3 ships dark behind its own capability flag. The capability-id lane proposes the id; none exists today. The parent chain runs through the Apps host and the §B prerequisites, the kill switch wins at every level, and a tenant may only narrow. The Gateway enforces DM-only, not the client.
- **Rollback.** Turning the flag or the kill switch off stops effects at the next recheck (S1), and every surface renders as `textFallback`. Compiled bindings, versions and data follow room retention. Denylisting a catalog or composition digest is the targeted rollback.
- **Order and ownership.**
  - The Gateway half (compile, envelope, versions, effect engine, scopes, grants, publish) belongs to dewee#3419, or to issues opened there after gate 4 closes.
  - The host half belongs to a future core-catalog renderer lane in app-core.
  - Both wait for the re-QA of this revision.
- **Test layers.**
  - Unit: compiler fixtures and the host renderer.
  - Integration: both hosts against clearly marked Gateway fakes.
  - Gateway: denial, revocation, version and concurrency paths.
  - End to end: a personal DM on web/PWA and on desktop WebView2, WKWebView and WebKitGTK.

  None of these tests has been run; they are specified only.

## E. Follow-up docs change (gate-6 docs PR; not in this PR)

- **PRD "Beta DONE (option A)".** Lane 3 is personal-DM-only in beta. Shared rooms follow an independent re-QA.
- **D23 amendment.** It gains a fifth reversible point: lane 3 is DM-only in beta, and agent writes to its own surface are output (U1).
- **PRD "always allow this tool in this app".** It becomes "always allow this control", keyed on the binding digest (B5).
- **Signing keys.** The PRD names the split (U2), including the separate Dewee composition-publishing key.
- **Lane-4 data model.** PRD l.113-115 (lane-4 widgets joining the model) gains "not for lane-3 surfaces in beta" (note §2, rule 4).
- **Limits and delays.** Final values for every limit and delay (S2, B8, B10, S4) come from staging measurements. Until then, each stays a proposal.
- **N1.** "Snapshot or patch" becomes `updateDataModel` path and value, and the dotted effect names become the dewee#3419 names.
