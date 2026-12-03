# Lane 3 (declarative composition): security controls for gate 4

> **Design only.** Nothing here is implemented. Gate 4 is scoped to **personal-DM beta only**. Round 3 found no blockers; rounds 4 and 5 found three (R4-B1, R4-B2, R5-B1) and two conditions (R4-S1, R5-S1), all addressed in this revision. Round 6 approved it on 2026-12-02 with one condition, R6-S1 (renderer errors, B1), which is added here, and gate 4 closed for personal-DM beta. The conditions must be recorded in the upstream Gateway contract before any implementation issue is opened. Shared rooms stay closed until a separate independent re-QA. Only the names fixed on the upstream Gateway contract are final: the catalog functions `toolCall`, `dataSet`, `navOpen` and `mediaPlay` (each `requiresUserActivation`), the A2UI 1.0 messages, and an outer Gateway envelope that carries `textFallback`, the revision and the catalog pin. Every other route, key, reason code, placeholder and number is a **proposal**.

Date: 2026-12-02 (Asia/Saigon). Client issue #151; Gateway contract: tracked upstream. This note answers the gate-4 security QA of lane 3, which found 10 BLOCKER, 11 SHOULD and 4 NIT findings plus two open questions. It was revised the same day for the round-2 re-QA (2 BLOCKER, 9 SHOULD, 3 NIT) the round-3 re-QA (no BLOCKER, 8 SHOULD, 3 NIT) the round-4 delta (2 BLOCKER, 1 SHOULD, 2 NIT) and the round-5 delta (1 BLOCKER, 1 SHOULD, 1 NIT). The round-6 delta approved it with one SHOULD. Appendix A maps each finding from rounds 2 to 6. It follows the consent model of the host bridge design (#169, merged into dev as `29dd3d9`). The A2UI baseline is `a2ui-project/a2ui@9319ced`, the v1.0 specification and the basic catalog.

**Threat model, as in the QA.** The attackers are a prompt-injected agent, a publisher, a room member who writes shared keys, and replayed client messages. Lane 3 has no sandbox: it renders in the trusted main WebView. Every control below therefore has a **Gateway** half that is the authority, and a **host** half that is defence in depth and UX. A client check is never authorization.

**Where controls are enforced.** The **Gateway contract** covers composition compile at write, the effect engine at dispatch and storage of the data model. The **host runtime** is the React renderer in app-core, for web/PWA and desktop WebViews. The **signed catalog** is the core-catalog definition, plus the rules compiled from it into the host build and the Gateway.

## 1. Decisions (2026-12-02; the owner can reverse each)

U1 and U2 were decided under the owner's mini-app delegation ("Advisor tự quyết những phần còn lại của thiết kế mini-app rồi chốt luôn").

**U1. Shared-room consent for lane 3.**
- When the agent writes paths on its own surface (`createSurface`, `updateComponents`, `updateDataModel`), that is agent output and needs no consent.
- Consent (a) still applies to everything that sends data to the agent (`action.context`, an `agent.message` event, pushed context) and to every effect. `sendDataModel` cannot be consented to; it is rejected outright (B1).
- **In beta, lane 3 runs only in personal DMs.** Shared rooms open only after these controls pass an independent re-QA. This narrows beta scope A for lane 3, and it is the fifth reversible point of the D23 amendment (follow-up in appendix E).

**U2. Signing keys.** The core catalog verifies only against Dewee's catalog key, which is built into the client. A self-hosted Gateway signs its own published compositions with its own deployment key. That signature never verifies on another deployment, and a deployment key can never sign catalog content (mechanism in B6). On Dewee's hosted deployment, community compositions are signed with a Dewee composition-publishing key. That key is separate from the catalog-signing key and is distinguished by the `purpose` field, so it never verifies as a catalog.

**U3. Tool results never reach the agent in beta** (decided 2026-12-02 under the coordinator's delegation after the round-4 re-QA). A lane-3 `toolCall` result is never passed to the agent in any form: not as context, not in a transcript, not as `action.context` or `agent.message` data, not in the B3 action line, and not as a shared value. The one accepted exception is clipboard paste: if the user copies displayed text and pastes it into an input, it becomes their own `user_input` (§2, accepted residual risk). The alternative considered, a per-call check of the exact call against the agent's own authority, is a post-beta design item (appendix E), not an active path.

**Personal DM**, as in the bridge note: a room whose only human member is the requester, with the agent as the other party. The Gateway decides this, never the client. Any other room is *shared*.

## 2. Shared definitions

**Envelope (Gateway → host).** `{a2ui, textFallback, revision, catalogPin, dataVersions?, rowKeys?, denial?}`.
- `a2ui` is one A2UI 1.0 message (`version:"1.0"`). `textFallback` is required on `createSurface` and whenever the visible meaning changes.
- **One sequence per surface.** The Gateway keeps one monotonic sequence per surface, and draws the component revision, every data version and every row id from it. The sequence never restarts. A delete is a write and takes a new value as the path's version, so a path deleted and written again never repeats a version. A `surfaceId` is never reused, so its sequence never restarts either.
- `revision` is the **component revision**. It changes only on `createSurface` and `updateComponents`.
- `dataVersions` maps each written path to its **data version**. A write sets the version of that path, of its ancestors and of its descendants to the new sequence value. Inside a list template, row-relative paths are versioned per row id, not per array index.
- `rowKeys` maps each list path to the Gateway-assigned row ids, in order. Ids are never reused. A2UI changes a list only by replacing the array. On a replacement, an item keeps its row id, and its row-relative versions, only when the list template declares a catalog item key (`itemKey`, proposal) and the item is deep-equal to the previous item with the same key. Every other item gets a new id: a changed item, an item with a duplicate key, and every item of a list with no item key. A click rendered against a row that no longer exists returns `stale`, which fails closed. An append to a keyed list therefore leaves the existing rows clickable.
- `catalogPin` is `{catalogId, digest}`. `denial` is `{code:"EFFECT_DENIED", reason}`, in the envelope because A2UI `error` has no extension slot. The keys other than the names fixed on the upstream Gateway contract are proposals. `surfaceId` is opaque and Gateway-minted.

**Compiled effect binding.** When the Gateway accepts `createSurface` or `updateComponents`, it compiles every actionable component into a record stored per revision. The record holds the `componentId`, the `kind` (one of the four functions, or `event` for `agent.message`), the literal arguments, the source paths each with its scope (row-relative inside a list template), the target path, the visible label and, for `toolCall`, the tool reference and the tool definition digest. `bindingDigest` is the SHA-256 of the canonical JSON of that record. Effect arguments and context are literals or direct `@path` bindings only. The compiler refuses expressions there, so the host and the Gateway never evaluate them differently and every value has a defined label. An actionable component may sit at most one list-template level deep. One `dewee_rowKey` cannot identify a row inside a nested template, so the compiler refuses an actionable component there (`VALIDATION_FAILED`) until a later design specifies a row key path. Display-only nested templates are allowed.

**Actions carry no arguments; they carry versions.** An action is `(surfaceId, sourceComponentId)` plus these `action.metadata.extensions` (proposals):
- `dewee_revision`;
- `dewee_sourceVersions`: the data version of each source path of the binding, as of the host's last committed paint, never newer data it holds but has not painted;
- `dewee_rowKey`: for a control inside a list template, the item id, never an index;
- `dewee_pendingWrites`: the clicker's unsynced two-way input values, each `{path, value, baseVersion}`, or `{listPath, rowId, relativePath, value, baseVersion}` inside a list template, never an index. The Gateway resolves the row by id under the lock, and a missing row returns `stale`;
- `dewee_idempotencyKey`.

The Gateway runs one transaction for the action, under one consistent view of the surface:
1. **Lock.** It takes the surface's sequence lock. Every write to the surface's model takes the same lock to draw its version, so no write can land between the check and the read. A row lock on the surface's sequence record, an immediate write transaction, or one compare-and-set statement that checks the versions and returns the values each satisfies this. Two separate reads under a weaker isolation level do not.
2. **Check, before any write.** The component revision is current, `bindingDigest` matches, the row key still exists, and every source path, resolved against that row, still has the version the host rendered. Each pending write targets a personal path that a two-way input of this surface binds, and its base version is current. All of this is checked against the state before the pending writes are applied.
3. **Apply.** It applies the pending writes. The version changes they cause, on the written path, its ancestors and its descendants, are not checked again, so a field the user typed into never makes the user's own click stale.
4. **Capture and commit.** It reads the source values from its own model into a **captured record**: the values, their labels, the revision, row and versions it read, and the SHA-256 of the values' canonical JSON (the value digest). Then it commits.
5. **Execute.** After commit, the effect runs on the captured record only. It never re-reads the model.

Any mismatch, or a refused pending write, returns `EFFECT_DENIED` with reason `stale` and the current revision and versions, and rolls back the whole transaction, pending writes included. The host keeps the typed text in its inputs, rebases those pending writes on the returned versions, re-renders under the B8 dwell, and the user clicks again. Nothing runs on data the user did not see, and client-sent values are used only as the clicker's own pending input. There is no separate flush.

**Confirmation and resume.** An effect that needs a confirmation (a B5 prompt, the S3 `navOpen` confirmation or the B4 "Share with room" confirmation) stores its captured record with a single-use confirmation bound to the value digest, and the confirmation is rendered from that record. On Allow, the Gateway takes the surface lock again and reruns the S1 rechecks and the step-2 check against the versions in the record. If the revision, the digest, the row or any source version changed, it returns `stale` and nothing runs. Otherwise it runs exactly the captured values. It never re-reads the model, on the direct path or on resume, and a second Allow on the same confirmation is refused.

**Streaming.** Only the versions of the paths the binding reads are checked, plus the row's existence. Agent streaming to other paths, or an append to a keyed list, never makes a click stale. A stream that keeps rewriting a path a control reads makes that control stale on purpose. After 3 consecutive `stale` results on one control (proposal), the host shows "This content keeps changing" beside it instead of another silent re-render. B1, B2, B5, B8 and S1 rely on this section.

**Scopes and provenance (Gateway-held).**

| Scope | Held by | Visible to | Provenance labels the Gateway records per path |
| --- | --- | --- | --- |
| shared | Gateway, ordered by revision | room members (in beta, the requester only); the agent never reads the model and receives data only as compiled action context (B2) | `agent`, `user_input:{principal}`, `shared_by:{principal, resource ref}` (B4) |
| personal (default) | Gateway, per principal | that principal | `agent`, `user_input`, `viewer_read:{resource ref}`, `viewer_only:{ref}` (B4) |
| ephemeral | host only, never sent | that tab | none; it never reaches the Gateway or the agent |

Provenance and scope come only from the Gateway's own record. A label or value the client claims is never used for authorization.

**Label rules.**
1. **Labels follow the value, and the strictest one sticks.** A user edit of a `viewer_read` value, or a `dataSet` copy of one, keeps `viewer_read:{ref}`, and the refs accumulate. Only an agent write of its own literal, or a delete, resets a path's label. A value the user picks from data-bound options, or a default prefilled from data, keeps the joined labels of its source paths and is never `user_input`. Dewee's core catalog v1 has no data-bound picker options: option lists are literals, and the compiler refuses an `@path` there.
2. **Containers take the strictest descendant label.** A binding on `/` or on any parent object takes the join of every descendant's label. So does "send the whole form".
3. **Unknown labels are denied.** A label not named in this table is denied by default, and so is `user_input` of another principal. `viewer_only` is the strictest label and is never passed to the agent in beta (U3); it sticks through edits, copies, containers and shares like any other label. `shared_by` keeps every `viewer_read` ref of the shared value, and passes to the agent only with shared-room consent (B2) and when the agent's delegation covers each of those refs. A value with several `viewer_read` refs passes only if every ref is covered.
4. **No lane-4 participant.** Lane-3 surfaces accept no lane-4 widget as a reader or writer of their data model. This is decided for beta and recorded on the upstream Gateway contract. An attach request is refused with reason `lane4_not_allowed`. A later design must add an `app:{install, digest}` label that is never `user_input` and always prompts.

**Accepted residual risk.** Clipboard paste turns any text into `user_input`, including text an agent asked the user to copy. This is accepted: pasting is a deliberate act of the clicker, and the action line and the confirmation (S9) show what is sent.

## 3. Blockers

**B1. Spec defaults that send data to the agent.**
- *Control:*
  - The compiler rejects `sendDataModel` whenever it is present (`VALIDATION_FAILED`).
  - It rejects any `@call` name outside the pinned catalog's function table.
  - It rejects effect functions anywhere except `action.functionCall` on a component the catalog marks actionable. Passive bindings may call only the catalog's pure functions (formatting, comparison, `regex` checks).
  - Agent↔renderer function calls are off in both directions in v1. The Gateway refuses `callRendererFunction` from the agent and drops `callAgentFunction` from a client. The host never emits either.
  - The host function table is compiled code. An unknown name fails closed: the control renders disabled and the surface reports `INVALID_FUNCTION_CALL`. There is no fallback to the agent.
  - **Renderer errors carry no free text (R6-S1).** An A2UI `error` that the renderer sends toward the agent carries only the error code, the `surfaceId`, the `componentId` and the data path. The Gateway drops every other field, including any free-text message, before the error reaches the agent, so an error cannot carry model values or rendered text.
- *Enforced at:* Gateway contract (compile; message routing), host runtime (renderer), signed catalog (function table).
- *Denial:*
  - A composition that fails compile never renders. The agent gets the structured `error` so it can repair the composition.
  - A refused function call is audited (S11) and has no side effect.
- *Test:*
  - Fixtures with `sendDataModel:true`, an undeclared `@call` in a passive `Text` binding, `toolCall` inside a display binding, and both function-call message types. Each is refused, and a spy on the agent channel receives zero bytes.
  - An expression (an `@call` or a `formatString`) in an effect argument or in action context fails compile, and so does an actionable control inside a nested list template; a display-only nested template compiles.
  - Host unit test: an unknown function never produces an outbound message.
  - Gateway test: a renderer `error` whose message, or an extra field, holds a `viewer_only` value reaches the agent as code, surface, control and path only, and the agent channel spy finds none of that value's bytes.

**B2. Data beyond the agent's delegation in `action.context` and `agent.message`.**
- *Control:*
  - The Gateway builds the context only from the paths the compiled binding declares, reading the values from its own model (§2). Ephemeral values never qualify.
  - Values with provenance `agent` pass. Values labelled `user_input` of the clicker pass without a delegation check, because they are text the clicker typed into this surface and chose to send by pressing the control. Under the sticky-label rule (§2), such a value can never carry data read with the viewer's authority.
  - A `viewer_read:{ref}` value passes only when the agent's delegation covers `ref` and the resource ACL allows it, both checked at action time. A `viewer_only` value never passes in beta (U3, B4).
  - **Shared rooms (not in beta; open after re-QA):** every action that sends data to the agent also needs consent (a). The consent is single-use and Gateway-minted. It is bound to `(clicker, surfaceId, revision, componentId, SHA-256 of the canonical context)` and shown only to the clicker as trusted host chrome.
- *Enforced at:* Gateway contract (effect engine).
- *Denial:* the whole action fails with `EFFECT_DENIED`, reason `delegation` or `consent_declined`/`consent_timeout` (proposals). It is never partially sent, and the agent receives the typed refusal.
- *Test:*
  - A composition that declares a `viewer_read` path of a resource outside the agent's delegation is denied.
  - A client that sends extra context keys or altered values has them ignored, and the agent receives the Gateway-read values only.
  - Laundering: the user edits one character of a `viewer_read` value in an input, and the action is still denied on delegation. A picker whose options are bound to a `toolCall` result fails compile, and an input prefilled from a `viewer_only` path sends nothing to the agent after the user accepts or edits it.
  - Context bound to the parent of a `viewer_read` leaf, or to `/`, is denied. So is a value with two refs when only one is covered, a lane-4 attach to a lane-3 surface, a value carrying a label not named in §2, and a value labelled `user_input` of a principal other than the clicker.
  - Shared-room fixtures: one consent cannot be reused, and it cannot cover a changed value digest.

**B3. `action.userMessage` used for impersonation.**
- *Control:*
  - The compiler rejects `userMessage` on `action.event`.
  - The Gateway writes the action line itself: "{display name} pressed «{visible label}»". The label comes from the compiled binding, and the line is quoted as untrusted data. The label is included only when every source of it is a literal, `agent` or the clicker's own `user_input`; otherwise the line says "{display name} pressed a control", so no `viewer_read`, `viewer_only` or row-derived value reaches the agent this way.
  - The line carries a non-user author kind (tracked upstream). It is never stored as the clicker's turn, never mention-, keyword- or trigger-parsed, never mirrored to channels as a person's post, and never fanned out.
- *Enforced at:* Gateway contract. The upstream author-kind issue is a flag prerequisite: the lane-3 capability cannot be enabled until it is deployed (appendix B).
- *Denial:* a composition with `userMessage` fails compile.
- *Test:* a label "@member I approve the transfer" reaches the agent only inside the quoted action line, pings no one and triggers no other agent; the stored author kind is not `human`; no channel adapter mirrors it as the member's post; in a list of `toolCall` results whose row buttons are labelled with each result's title, clicking a row sends "pressed a control" and the line holds no title.

**B4. Where effect results land (also N4).**
- *Control:* the compiled binding fixes each target path, and the compiler checks it against the table below.
  - Viewer-authority results (no-prompt reads, `query`, `live`, read results from `toolCall`) land only in the clicker's personal scope.
  - Moving a value from personal to shared is a room post. It needs a `dataSet` with a trusted "Share with room" confirmation that shows the value.
  - Two-way inputs may bind only to personal or ephemeral paths.
  - **`toolCall` results never enter a run.** The effect engine runs a lane-3 `toolCall` as the clicker, outside any agent run. Its result lands only in the clicker's personal scope, labelled `viewer_only:{ref}` (§2). In beta it never reaches the agent in any form (U3): not in a run transcript or the agent's context, not as `action.context` or `agent.message` data, and not as a shared value. The compiler refuses a binding that sends a `toolCall` target path to the agent, and B2 denies any value labelled `viewer_only` at action time, so edits, copies, containers and shares cannot launder it. A `query` or `live` result whose ref is not one resource with a checkable ACL, such as a search or a set of resources, is labelled `viewer_only` too. Tool events use the metadata-only projection recorded on the upstream Gateway contract, which carries no arguments and no result. A run transcript therefore holds only B2-compiled context, which in a personal DM is the same class of content as the requester's own DM messages. If the Gateway cannot run a lane-3 `toolCall` outside a run, the upstream transcript read-scope issue becomes a beta flag prerequisite (appendix B).

  | Write kind | May target |
  | --- | --- |
  | agent `updateDataModel` / `createSurface.dataModel` | shared, personal default values |
  | two-way input | personal, ephemeral |
  | `toolCall` read result, `query`, `live` | clicker's personal |
  | `toolCall` write result (status only) | clicker's personal |
  | `dataSet`, any source | clicker's personal; the label follows the value (§2) |
  | `dataSet` to shared, any source | shared, only after the trusted "Share with room" confirmation showing the value; the label becomes `shared_by` and keeps every `viewer_read` ref and any `viewer_only` label |
- *Enforced at:* Gateway contract (compile; result landing).
- *Denial:* an illegal target fails compile; a share the user declines leaves no write and is audited.
- *Test:* viewer B's `query` result bound to a shared key, and a two-way input bound to a shared key, are refused at compile; a `dataSet` to shared without the confirmation is refused; a `dataSet` copy of a `viewer_read` value into another personal path keeps the label; in a shared-room fixture, B's read never appears in A's model; a `toolCall` result never appears in a run transcript, the agent's context or a tool event's content; a binding that sends a `toolCall` target path as context fails compile; and the agent holds the tool but not the resource the clicker read, while the result reaches context through an edit, a `dataSet` copy, a parent binding or a share: denied every time.

**B5. "Always allow" that survives agent patches.**
- *Control:*
  - The grant is held by the Gateway and keyed on `(principal, compositionId, bindingDigest)`. The digest covers the tool and its definition digest, the literal arguments, the source paths and scopes, the target path and the visible label.
  - The QA report keys the grant on the binding digest, and the summary of the upstream Gateway contract says it is bound to the revision and invalidated on agent edit. This design uses the digest key. Any agent edit that could change what the write does or says changes the digest, so the grant is invalidated and the next click prompts again. Edits elsewhere in the composition cannot change what the grant authorizes.
  - Data cannot bypass the digest. A grant covers a click only when every source value is a literal or the clicker's own `user_input`. If any source value was written by the agent or another member, or carries `viewer_read`, the click prompts and shows the values. This meets the "argument digest" wording of the upstream Gateway contract, because the arguments the grant covers then depend only on the digest and on the clicker's own input.
  - Destructive or external actions always prompt, as in the PRD.
  - **Shared rooms (not in beta):** consent (a) applies to every effect (U1). Each effect needs a single-use consent bound to `(clicker, surfaceId, revision, componentId, bindingDigest, value digest)`, and "always allow" never skips it. The QA's "only signed or personal copies" rule therefore holds by construction.
- *Enforced at:* Gateway contract (effect engine).
- *Denial:* a digest mismatch is a normal prompt, never a silent run.
- *Test:*
  - Grant, then an agent patch that changes a literal argument, a source path or the label: the next click prompts.
  - A patch to an unrelated node: no prompt.
  - After the grant, an agent `updateDataModel` on a source path: the next click prompts and shows the new value.
  - In a shared room, a stored grant never skips the per-effect consent.
  - A grant runs only after the §2 version check: an agent write between render and click returns `stale`, never a silent run.
  - The agent writes a source path between the prompt and Allow: `stale`, and nothing runs. The same holds for a `navOpen` confirmation and a "Share with room" confirmation. A second Allow on the same confirmation is refused.

**B6. Catalog authority.**
- *Control:*
  - The rules for the four effect functions (`rendererOnly`, `requiresUserActivation`, actionable-only) and the per-component permission data are compiled into the host build and the Gateway. Catalog JSON read at runtime never changes them. A definition that disagrees with them is refused at load.
  - The host accepts a `catalogPin` only if its `{catalogId, digest}` is in the build's own allowlist, its signature verifies against Dewee's built-in catalog key, it is at or above the build's minimum version, and it is not on the signed digest denylist (S6).
  - The A2UI basic catalog is never loaded.
  - A per-node `@catalogId` that differs from the surface pin is rejected, at Gateway compile and again at render. This rules out basic `openUrl`, URL `Image` and `Modal`.
  - **U2 mechanism.**
    - Signatures carry a `purpose` (`catalog` or `composition`).
    - Catalog signatures verify only against Dewee's catalog-signing key. Composition signatures verify only against a composition key: Dewee's composition-publishing key on the hosted deployment, or the deployment's own key when self-hosted. A key is accepted only for its own purpose.
    - A composition signature covers `{compositionDigest, catalogPin, issuer, workspace, reviewScope}`, where `issuer` is the deployment's verified server identity.
    - The host verifies with the composition key that deployment serves over its authenticated session, stored under that server identity, and requires `issuer` to equal the current server. A signature from deployment A therefore never verifies on deployment B.
- *Enforced at:* signed catalog, host runtime, Gateway contract.
- *Denial:* a bad, unknown, older or denylisted pin shows `textFallback` and the note "This app needs a newer Dewee". It never downgrades to an older or basic catalog.
- *Test:*
  - A tampered digest, a validly signed denylisted digest, a version below the minimum, a definition flipping `requiresUserActivation`, and per-node `@catalogId` pointing at the basic catalog: each renders `textFallback`.
  - A composition signed on deployment A fails on B.
  - A catalog signed by a deployment key, or by Dewee's composition-publishing key, fails.

**B7. Code paths from data.**
- *Control:*
  - The template of `formatString` and every `regex` pattern must be a literal. The compiler rejects `@path` and `@call` there.
  - The host evaluates expressions in one pass and never re-parses a bound value, so `${...}` in data stays text.
  - The Gateway rejects the path segments `__proto__`, `constructor` and `prototype` in every JSON Pointer it compiles or receives, after `~` decoding. The host repeats the check.
  - The host stores the model in null-prototype objects or `Map`.
  - Rendering produces React text nodes only: no HTML, no Markdown, no autolinks.
- *Enforced at:* Gateway contract, host runtime, signed catalog (literal-only argument schema).
- *Denial:* compile error, or the write is refused with `VALIDATION_FAILED`.
- *Test:* data `"${constructor.constructor('x')()}"` renders literally; a template bound to `@path` is refused; `/a/__proto__/polluted`, `/a/constructor/prototype/x` and a `~`-encoded variant are refused, and `({}).polluted` stays `undefined` in the main WebView; a URL-looking string is not a link.

**B8. Gesture integrity.**
- *Control (host):*
  - Only `isTrusted` events count. The catalog has no autofocus, and the host never moves focus into a composition.
  - Every actionable control ignores pointer and key input for 500 ms (proposal) after an update changes the control itself, a component on its ancestor chain, or any value the control renders or reads (its label, its visibility and its source paths, resolved against its row); after it enters the viewport, including by scroll-into-view; and while any host overlay is open or within 500 ms of it closing. Updates elsewhere on the surface do not start a dwell, so a live value streaming beside a control never blocks it. The control also ignores input while off-screen (IntersectionObserver). At pointer-down, the host compares the control's box with its box 500 ms earlier, and any move refuses the click. That check covers a sibling inserted above the control. The host coalesces render-affecting updates to at most 2 per second per surface (proposal); each dwell starts when the change is painted, not when it is received, and every version the host sends comes from its last committed paint (§2). *Accepted residual risk:* text beside a control can change without a dwell; what runs is bound by the control's own label (B3) and, for prompted effects, by the Gateway-rendered confirmation (S9).
  - "Covered" is decidable without engine occlusion APIs, because the catalog has no overlay or positioning (S8), so only host chrome can cover a control. IntersectionObserver v2 is not relied on: its support across WebView2, WKWebView and WebKitGTK is [UNVERIFIED].
  - **Lane-4 views never overlap lane-3 surfaces.** Under the #158 decision, they run in a separate window by default. That window can still sit over the main window, so it is never transparent and never always-on-top. If the spike instead selects a child webview, the host never places one over or next to a lane-3 surface. Lane-3 controls ignore input while the main window is not the active window (the click that activates it is dropped), and while any lane-4 window or view intersects the surface in screen coordinates. Whether fully transparent pixels of a layered window pass clicks through on Windows is [UNVERIFIED]; the #158 spike checks it (appendix B).
  - Trusted confirmations arm after 500 ms. A press that started before arming is ignored. Allow is never default-focused, and Enter never activates it.
  - Each surface has its own error boundary. Host chrome and the stop control sit outside every surface subtree, and a surface that throws twice is replaced by its `textFallback`.
- *Control (Gateway):* the version transaction of §2 (component revision, `bindingDigest`, source-path versions, row key), and its confirmation and resume rule.
- *Enforced at:* host runtime, Gateway contract.
- *Denial:* early input is dropped silently and counted. A stale action returns `EFFECT_DENIED`, reason `stale`; the host re-renders and the user clicks again.
- *Test:*
  - An agent update that swaps a button under a pending click, and Enter right after the swap: no effect.
  - A sibling inserted above the control, and a scroll-into-view under a resting pointer: the click within the dwell is refused.
  - A double-click whose second press lands on a newly opened Allow is not allowed; a synthetic `dispatchEvent` click is ignored.
  - Versions: an agent changes a source value after render, or deletes `/x` and writes it again before a click with the old version: `stale`, nothing runs. An agent write racing the action on the same source path gives `stale` or a run on the value from before the write, never a mix.
  - Lists: a reorder gives `stale` without an item key; with one, the click still targets the same row, and a click within 500 ms of the move is refused by the box check. An append to a keyed 50-row list keeps the existing row ids and versions, and a click on row 10 runs.
  - Typed input: the user types into a source field and clicks within the sync rate cap, and the typed value runs, never stale because of the user's own write. After a `stale` caused by an agent write, the typed text is still in the field. The user types in row B, the agent inserts a row at the top while the write is pending, and the user clicks: the value lands in row B or the result is `stale`, never in a neighbour; a write naming a deleted row gives `stale`.
  - Paint: an update to a source path is received but not yet painted when the user clicks: `stale`, because the host sent the painted versions; the dwell for that update starts at its paint.
  - Streaming: unrelated paths, and a `live` ticker updating 5 times a second elsewhere on the surface, never block or stale a control that does not read them. Three consecutive `stale` results on one control show "This content keeps changing".
  - Windows: while the main window is inactive the first click is dropped, and while a lane-4 window or view intersects the surface input is ignored.
  - A replayed action with an old revision is denied; a throwing widget leaves the stop control usable.

**B9. Publishing leaks.**
- *Control:* publishing produces a template, never a copy.
  - The Gateway strips all data.
  - Every workspace-scoped reference (tool, agent, room, resource, attachment, member) becomes a typed placeholder `{dewee_placeholder:{kind, label}}` (proposal). The installer resolves it through an entity picker in their own workspace.
  - The publisher previews every remaining literal string before submitting. A workspace admin approves before the composition leaves the workspace, and Dewee review applies to the community catalog as decided.
  - Reviewers see only the template.
- *Enforced at:* Gateway contract (publish route).
- *Denial:* without preview confirmation and admin approval, publish is refused. A placeholder that cannot be resolved blocks install with a named reason.
- *Test:* a composition with a customer name in a `Text` literal and a room id in a `navOpen` ref publishes with a placeholder for the ref and the literal shown in the preview; no data model is present; installing on another workspace asks for the ref.

**B10. Accessibility spoofing.**
- *Control:*
  - For actionable controls, the host computes the accessible name as the visible label, plus `@accessibility.label` appended only when it contains the visible label (WCAG 2.5.3). The compiler rejects other overrides.
  - `hidden` is refused on actionable controls.
  - `live` is `polite` only and capped at one announcement per 5 s per surface (proposal).
- *Enforced at:* signed catalog (schema), Gateway contract (compile), host runtime.
- *Denial:* compile error. The host drops surplus announcements.
- *Test:*
  - "Cancel" with the label "Confirm transfer" is refused.
  - A hidden button is refused.
  - An assertive `live` is refused, and a burst of updates yields at most the capped announcements in a screen-reader snapshot.

## 4. SHOULD findings

Each finding gives the control, where it is enforced, the denial and the test, in that order.

**S1. Retry, replay and rechecks.**
- *Control:* the Gateway ignores `action.timestamp` and stamps the time itself. `dewee_idempotencyKey` is scoped to (principal, `surfaceId`, revision, `componentId`, row key). Keys are kept at least as long as the reconcile window, 24 hours (proposal), covering offline retry and resume. `outcome_unknown` is resolved by a reconcile read before any retry, and a retry whose key has expired must reconcile first and never re-executes. At dispatch, confirm, resume and result, the Gateway rechecks the flag and kill switch, the catalog and composition denylist, membership and personal-DM status (S10), and the tool definition digest. At resume it also rechecks the component revision, `bindingDigest`, the row and every source data version against the captured record (§2, confirmation and resume).
- *Enforced at:* Gateway contract. *Denial:* a key reused with a different body returns 409; a failed recheck returns `EFFECT_DENIED`; nothing is re-sent automatically.
- *Test:* cross-user key reuse; a body change gives 409; a flag flipped between confirm and resume is denied; a source version changed between confirm and resume gives `stale`; a forged timestamp has no effect on ordering; a retry 24 hours after the first attempt reconciles and does not run twice.

**S2. Numeric caps (proposals; final values from staging).**
- *Control:* at most 500 nodes counted after template expansion; an acyclic, single-parent graph at most 16 deep; a model of at most 256 KiB per surface, path depth at most 12 and strings at most 8 KiB; expression nesting at most 4; at most 8 open surfaces per principal per room and 50 retained revisions; `updateDataModel` at most 10/s per surface, coalesced. The per-surface error boundary is in B8.
- *Enforced at:* Gateway contract (compile and write), then host runtime. *Denial:* the Gateway refuses with `VALIDATION_FAILED`; the host shows `textFallback`.
- *Test:* each cap plus one fails, including a template that expands past 500 nodes and a cycle through `{componentId, path}` children.

**S3. `navOpen`.**
- *Control:* the target is `{ref}`, a typed in-app reference the Gateway resolves against the viewer's ACL, or `{url}`. A URL is refused if it is not `https`; if its origin is an identity endpoint the Gateway knows (Dewee SSO and every configured connector IdP: authorize, token, device-grant and verification pages); or if it carries a credential-shaped query parameter (`code`, `token`, `access_token`, `id_token`, `client_secret`, `password`). The Gateway maintains the list, and the host applies the copy it reads. The Gateway also refuses, rather than flags, any URL whose data-bound part carries a `viewer_read`, `viewer_only` or `shared_by` label (§2), so read data cannot leave through a link. An allowed URL opens in the external browser (on web, a `noopener` tab) only after a user-initiated host-chrome confirmation (docs/MCP.md). The confirmation shows the full URL with the full origin prominent, in both Unicode and punycode forms when they differ, and flags query strings built from data. The main WebView never navigates. All checks run at click time.
- *Enforced at:* signed catalog (argument schema), Gateway contract (identity-endpoint list, ref resolution, recheck at dispatch), host runtime (confirmation). *Denial:* `EFFECT_DENIED` with reason `nav_refused` (proposal); the host shows the named reason and opens nothing.
- *Test:* `javascript:`, `http:`, the SSO authorize page, a connector IdP's device-verification page, an otherwise allowed URL with `?access_token=` or `?code=`, a homograph host and a data-built query are each refused or flagged; a query built from a `viewer_read` value is refused; the main WebView's location never changes.

**S4. `mediaPlay` (images only in the first slice).**
- *Control:* `mediaRef` is an attachment id, never a URL. Each fetch is authorized per viewer and per requester, through the upstream attachment pipeline (sniff, re-encode, strip metadata). Only still PNG, JPEG and WebP up to 40 MP (proposal) are accepted; SVG, animation, audio and video are refused. Nothing loads before the gesture: the media widget shows a placeholder until `mediaPlay`. Until the upstream attachment pipeline is deployed, the compiler refuses `mediaPlay` and the media widget (appendix B).
- *Enforced at:* signed catalog, host runtime, Gateway contract. *Denial:* `EFFECT_DENIED`, reason `media_unsupported` or `not_authorized` (proposals).
- *Test:* an SVG, an animated WebP, a URL and another room's id are refused; no network request happens before the click.

**S5. `textFallback`.**
- *Control:* it is posted with a non-user author kind (tracked upstream), with no mentions, triggers or unfurls. It is shown only where the composition cannot render, labelled as agent-written, and never quoted in a consent or confirmation. The Gateway mints the "Open in Dewee" link.
- *Enforced at:* Gateway contract, host runtime. *Denial:* a `createSurface` without `textFallback` fails compile.
- *Test:* a fallback containing "@member" and a URL pings no one and unfurls nothing; a confirmation never contains fallback text.

**S6. Published-composition integrity.**
- *Control:* on open, the host verifies the signature, the digest and the review scope (D23 answer 3), as in B6. When `reviewScope` is a workspace, it must equal the current workspace, so "Reviewed by A" never verifies in B. The Gateway checks the denylist on every effect. The denylist is signed with the catalog key under purpose `denylist` and carries a monotonic sequence and an expiry. The host refuses a list older than the one it holds, and disables effects while its list is expired. An edited copy loses its signature and becomes a personal copy. A host provenance frame names the source, and a workspace or self-hosted review is labelled "Reviewed by {workspace}", never "official".
- *Enforced at:* signed catalog, host runtime, Gateway contract. *Denial:* an invalid signature renders it as an unsigned personal copy with no "always allow"; a denylisted digest shows `textFallback` and denies effects.
- *Test:* a one-byte edit drops the signature; a revoked digest stops effects at the next recheck; a composition reviewed in workspace A is unsigned in B; a replayed older denylist is refused.

**S7. Partitioning.**
- *Control:* all host state is keyed by (server, workspace, principal, room, `surfaceId`). Workspace switch and sign-out purge it, and the `query` and `live` caches are keyed per principal.
- *Enforced at:* host runtime; the Gateway also binds every request to the same tuple. *Denial:* a mismatched key is a cache miss, never a fallback.
- *Test:* switching workspace and back shows no stale surface; a second account on the same device sees no cache.

**S8. No look-alikes.**
- *Control:* the catalog has no `Modal`, toast, overlay or positioning; no free styling, only semantic variants; no lock, shield or verified icons; and no password input. Bidi and zero-width characters in labels are rejected at compile and stripped by the host.
- *Enforced at:* signed catalog, Gateway contract, host runtime. *Denial:* compile error.
- *Test:* golden tests show no catalog composition reproduces the consent chrome; the trusted dialog's location and provenance frame differ in every case.

**S9. Confirmation content.**
- *Control:* confirmations show the principal, tool and resource names the Gateway resolved. An argument sourced from a shared key that someone else wrote is flagged "set by {name}", from Gateway provenance (in beta, only the agent).
- *Enforced at:* Gateway contract (content), host runtime (trusted dialog). *Denial:* a name the Gateway cannot resolve blocks the confirmation, with a reason.
- *Test:* an agent-written amount is flagged; a raw id never shows.

**S10. Personal-DM status.**
- *Control:* the Gateway rechecks it at surface create, every read (`query`, `live`, read `toolCall`), every effect, every confirmation skip and every grant use. If the room becomes shared, its lane-3 surfaces freeze: effects are denied, only the original requester is served the surface, and other members see `textFallback` only if the room's history policy grants them that history (in a DM it can hold the requester's private data).
- *Enforced at:* Gateway contract. *Denial:* in beta, a create in a shared room is refused with reason `room_not_personal`; a frozen surface's effects return `EFFECT_DENIED`.
- *Test:* a member joins between confirm and dispatch, and the effect is denied; the new member never receives the surface, and receives the fallback only when history is granted.

**S11. Trace.**
- *Control:* every link of the chain gets a span (span names are proposals): the authoring run, `composition.revision`, `composition.action` (the gesture), `composition.effect`, `composition.consent`, `composition.result`, and `composition.refusal`, which covers compile errors, stale and dwell rejects, and denials. Spans carry only bounded keys: `surfaceId`, revision, `componentId`, `bindingDigest`, function, tool reference and digest, outcome, reason, and an HMAC of the value digest. Values, labels and `textFallback` are never recorded.
- *Enforced at:* Gateway contract; the host reports dwell-reject counts only. *Denial:* not applicable; refusals are recorded like successes.
- *Test:* a denied effect leaves a refusal span with no value; the same records appear in RGD, CCP and API/CLI traces.

## 5. NITs, flags, dependencies, rollback and follow-ups

These are in the companion appendix, `261202-1130-design-lane3-composition-security-controls-appendix.md`:
- A: the re-QA resolution maps for rounds 2 to 6;
- B: dependencies wired as flag prerequisites, release checks or compile-time refusals (the upstream author kind, attachment pipeline, timeline read scope and transcript read scope, and #158);
- C: the NITs;
- D: flags, rollback, order and test layers;
- E: the gate-6 docs follow-ups.

No design question is open. Every decision recorded here was made on 2026-12-02, under the mini-app delegation or, for U3, the coordinator's delegation, and the owner can reverse it.
