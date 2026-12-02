# Lane 3 (declarative composition): security controls for gate 4

> **Design only.** Nothing here is implemented. No implementation issue is opened from this note until a fresh, independent QA re-checks gate 4 against it. Only the names fixed on dewee#3419 are final: the catalog functions `toolCall`, `dataSet`, `navOpen` and `mediaPlay` (each `requiresUserActivation`), the A2UI 1.0 messages, and an outer Gateway envelope that carries `textFallback`, the revision and the catalog pin. Every other route, key, reason code, placeholder and number is a **proposal**.

Date: 2026-12-02 (Asia/Saigon). Client issue #151; Gateway issue dewee#3419. This note answers the gate-4 security QA of lane 3, which found 10 BLOCKER, 11 SHOULD and 4 NIT findings plus two open questions. It follows the consent model of the host bridge design (`fdb3bc6`, on hold). The A2UI baseline is `a2ui-project/a2ui@9319ced`, the v1.0 specification and the basic catalog.

**Threat model, as in the QA.** The attackers are a prompt-injected agent, a publisher, a room member who writes shared keys, and replayed client messages. Lane 3 has no sandbox: it renders in the trusted main WebView. Every control below therefore has a **Gateway** half that is the authority, and a **host** half that is defence in depth and UX. A client check is never authorization.

**Where controls are enforced.** The **Gateway contract** covers composition compile at write, the effect engine at dispatch and storage of the data model. The **host runtime** is the React renderer in app-core, for web/PWA and desktop WebViews. The **signed catalog** is the core-catalog definition, plus the rules compiled from it into the host build and the Gateway.

## 1. Decisions (2026-12-02; the owner can reverse each)

Both were decided under the owner's mini-app delegation ("Advisor tự quyết những phần còn lại của thiết kế mini-app rồi chốt luôn").

**U1. Shared-room consent for lane 3.**
- When the agent writes paths on its own surface (`createSurface`, `updateComponents`, `updateDataModel`), that is agent output and needs no consent.
- Consent (a) still applies to everything that sends data to the agent (`action.context`, an `agent.message` event, pushed context) and to every effect. `sendDataModel` cannot be consented to; it is rejected outright (B1).
- **In beta, lane 3 runs only in personal DMs.** Shared rooms open only after these controls pass an independent re-QA. This narrows beta scope A for lane 3, and it is the fifth reversible point of the D23 amendment (follow-up in §6).

**U2. Signing keys.** The core catalog verifies only against Dewee's catalog key, which is built into the client. A self-hosted Gateway signs its own published compositions with its own deployment key. That signature never verifies on another deployment, and a deployment key can never sign catalog content (mechanism in B6). On Dewee's hosted deployment, community compositions are signed with a Dewee composition-publishing key. That key is separate from the catalog-signing key and is distinguished by the `purpose` field, so it never verifies as a catalog.

**Personal DM**, as in the bridge note: a room whose only human member is the requester, with the agent as the other party. The Gateway decides this, never the client. Any other room is *shared*.

## 2. Shared definitions

**Envelope (Gateway → host).** `{a2ui, textFallback, revision, catalogPin, denial?}`.
- `a2ui` is one A2UI 1.0 message (`version:"1.0"`). `textFallback` is required on `createSurface` and whenever the visible meaning changes. `revision` is a Gateway counter per surface.
- `catalogPin` is `{catalogId, digest}`; the key name is a proposal. `denial` is `{code:"EFFECT_DENIED", reason}` (proposal), and it sits in the envelope because A2UI `error` has no extension slot.
- `surfaceId` is opaque and Gateway-minted. Dewee-only action fields go in `action.metadata.extensions`: `dewee_revision` and `dewee_idempotencyKey` (proposals).

**Compiled effect binding.** When the Gateway accepts `createSurface` or `updateComponents`, it compiles every actionable component into a record stored per revision. The record holds the `componentId`, the `kind` (one of the four functions, or `event` for `agent.message`), the literal arguments, the source paths each with its scope, the target path, the visible label and, for `toolCall`, the tool reference and the tool definition digest. `bindingDigest` is the SHA-256 of the canonical JSON of that record.

**Actions carry no arguments.** An action identifies `(surfaceId, dewee_revision, sourceComponentId)`. The Gateway executes the compiled binding at that revision, reads every source value from its own stored model, and ignores any arguments or context the client sent. B1, B2, B5, B8 and S1 rely on this.

**Scopes and provenance (Gateway-held).**

| Scope | Held by | Visible to | Provenance labels the Gateway records per path |
| --- | --- | --- | --- |
| shared | Gateway, ordered by revision | room members (in beta, the requester only); the agent never reads the model and receives data only as compiled action context (B2) | `agent`, `user_input:{principal}`, `shared_by:{principal, resource ref}` (B4) |
| personal (default) | Gateway, per principal | that principal | `agent`, `user_input`, `viewer_read:{resource ref}` |
| ephemeral | host only, never sent | that tab | none; it never reaches the Gateway or the agent |

Two-way inputs sync their personal-scope value to the Gateway (rate-capped, S2). The host flushes pending writes before it sends an action. Provenance and scope come only from the Gateway's own record. A label or value the client claims is never used for authorization.

**Labels follow the value, and the most restrictive one sticks.** A user edit of a `viewer_read` value, or a `dataSet` copy of one, keeps `viewer_read:{ref}` (the refs accumulate). Only an agent write of its own literal, or a delete, resets a path's label. A `user_input` label therefore never covers data the viewer read with their own authority.

## 3. Blockers

**B1. Spec defaults that send data to the agent.**
- *Control:*
  - The compiler rejects `sendDataModel` whenever it is present (`VALIDATION_FAILED`).
  - It rejects any `@call` name outside the pinned catalog's function table.
  - It rejects effect functions anywhere except `action.functionCall` on a component the catalog marks actionable. Passive bindings may call only the catalog's pure functions (formatting, comparison, `regex` checks).
  - Agent↔renderer function calls are off in both directions in v1. The Gateway refuses `callRendererFunction` from the agent and drops `callAgentFunction` from a client. The host never emits either.
  - The host function table is compiled code. An unknown name fails closed: the control renders disabled and the surface reports `INVALID_FUNCTION_CALL`. There is no fallback to the agent.
- *Enforced at:* Gateway contract (compile; message routing), host runtime (renderer), signed catalog (function table).
- *Denial:*
  - A composition that fails compile never renders. The agent gets the structured `error` so it can repair the composition.
  - A refused function call is audited (S11) and has no side effect.
- *Test:*
  - Fixtures with `sendDataModel:true`, an undeclared `@call` in a passive `Text` binding, `toolCall` inside a display binding, and both function-call message types. Each is refused, and a spy on the agent channel receives zero bytes.
  - Host unit test: an unknown function never produces an outbound message.

**B2. Data beyond the agent's delegation in `action.context` and `agent.message`.**
- *Control:*
  - The Gateway builds the context only from the paths the compiled binding declares, reading the values from its own model (§2). Ephemeral values never qualify.
  - Values with provenance `agent` pass. Values labelled `user_input` of the clicker pass without a delegation check, because they are text the clicker typed into this surface and chose to send by pressing the control. Under the sticky-label rule (§2), such a value can never carry data read with the viewer's authority.
  - A `viewer_read:{ref}` value passes only when the agent's delegation covers `ref` and the resource ACL allows it, both checked at action time.
  - **Shared rooms (not in beta; open after re-QA):** every action that sends data to the agent also needs consent (a). The consent is single-use and Gateway-minted. It is bound to `(clicker, surfaceId, revision, componentId, SHA-256 of the canonical context)` and shown only to the clicker as trusted host chrome.
- *Enforced at:* Gateway contract (effect engine).
- *Denial:*
  - The whole action fails with `EFFECT_DENIED`, reason `delegation` or `consent_declined`/`consent_timeout` (proposals). It is never partially sent.
  - The agent receives the typed refusal.
- *Test:*
  - A composition that declares a `viewer_read` path of a resource outside the agent's delegation is denied.
  - A client that sends extra context keys or altered values has them ignored, and the agent receives the Gateway-read values only.
  - Laundering: the user edits one character of a `viewer_read` value in an input, and the action is still denied on delegation.
  - Shared-room fixtures: one consent cannot be reused, and it cannot cover a changed value digest.

**B3. `action.userMessage` used for impersonation.**
- *Control:*
  - The compiler rejects `userMessage` on `action.event`.
  - The Gateway writes the action line itself: "{display name} pressed «{visible label}»". The label comes from the compiled binding, and the line is quoted as untrusted data.
  - The line carries a non-user author kind (dewee#3434). It is never stored as the clicker's turn, never mention-, keyword- or trigger-parsed, never mirrored to channels as a person's post, and never fanned out.
- *Enforced at:* Gateway contract.
- *Denial:* a composition with `userMessage` fails compile.
- *Test:*
  - A label "@member I approve the transfer" reaches the agent only inside the quoted action line, pings no one and triggers no other agent.
  - The stored message's author kind is not `human`.
  - A channel adapter does not mirror it as the member's post.

**B4. Where effect results land (also N4).**
- *Control:* the compiled binding fixes each target path, and the compiler checks it against the table below.
  - Viewer-authority results (no-prompt reads, `query`, `live`, read results from `toolCall`) land only in the clicker's personal scope.
  - Moving a value from personal to shared is a room post. It needs a `dataSet` with a trusted "Share with room" confirmation that shows the value.
  - Two-way inputs may bind only to personal or ephemeral paths.

  | Write kind | May target |
  | --- | --- |
  | agent `updateDataModel` / `createSurface.dataModel` | shared, personal default values |
  | two-way input | personal, ephemeral |
  | `toolCall` read result, `query`, `live` | clicker's personal |
  | `toolCall` write result (status only) | clicker's personal |
  | `dataSet`, any source | clicker's personal; the label follows the value (§2) |
  | `dataSet` to shared, any source | shared, only after the trusted "Share with room" confirmation showing the value; the label becomes `shared_by` |
- *Enforced at:* Gateway contract (compile; result landing).
- *Denial:*
  - An illegal target fails compile.
  - A share the user declines leaves no write and is audited.
- *Test:*
  - Viewer B's `query` result bound to a shared key is refused at compile.
  - A two-way input bound to a shared key is refused.
  - A `dataSet` to shared without the confirmation is refused; a `dataSet` copy of a `viewer_read` value into another personal path keeps the label.
  - Shared-room fixture: B's read never appears in A's model.

**B5. "Always allow" that survives agent patches.**
- *Control:*
  - The grant is held by the Gateway and keyed on `(principal, compositionId, bindingDigest)`. The digest covers the tool and its definition digest, the literal arguments, the source paths and scopes, the target path and the visible label.
  - The QA report keys the grant on the binding digest, and the #3419 summary says it is bound to the revision and invalidated on agent edit. This design uses the digest key. Any agent edit that could change what the write does or says changes the digest, so the grant is invalidated and the next click prompts again. Edits elsewhere in the composition cannot change what the grant authorizes.
  - Data cannot bypass the digest. A grant covers a click only when every source value is a literal or the clicker's own `user_input`. If any source value was written by the agent or another member, or carries `viewer_read`, the click prompts and shows the values. This meets the #3419 "argument digest" wording, because the arguments the grant covers then depend only on the digest and on the clicker's own input.
  - Destructive or external actions always prompt, as in the PRD.
  - **Shared rooms (not in beta):** consent (a) applies to every effect (U1). Each effect needs a single-use consent bound to `(clicker, surfaceId, revision, componentId, bindingDigest, value digest)`, and "always allow" never skips it. The QA's "only signed or personal copies" rule therefore holds by construction.
- *Enforced at:* Gateway contract (effect engine).
- *Denial:* a digest mismatch is a normal prompt, never a silent run.
- *Test:*
  - Grant, then an agent patch that changes a literal argument, a source path or the label: the next click prompts.
  - A patch to an unrelated node: no prompt.
  - After the grant, an agent `updateDataModel` on a source path: the next click prompts and shows the new value.
  - In a shared room, a stored grant never skips the per-effect consent.

**B6. Catalog authority.**
- *Control:*
  - The rules for the four effect functions (`rendererOnly`, `requiresUserActivation`, actionable-only) and the per-component permission data are compiled into the host build and the Gateway. Catalog JSON read at runtime never changes them. A definition that disagrees with them is refused at load.
  - The host accepts only a `catalogPin` that meets all four conditions:
    - its `{catalogId, digest}` is in the build's own allowlist;
    - its signature verifies against Dewee's built-in catalog key;
    - it is at or above the build's minimum version;
    - it is not on the signed digest denylist the Gateway serves.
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
- *Test:*
  - Data `"${constructor.constructor('x')()}"` renders literally.
  - A template bound to `@path` is refused.
  - `/a/__proto__/polluted`, `/a/constructor/prototype/x` and a `~`-encoded variant are refused, and `({}).polluted` stays `undefined` in the main WebView.
  - A URL-looking string is not a link.

**B8. Gesture integrity.**
- *Control (host):*
  - Only `isTrusted` events count. The catalog has no autofocus, and the host never moves focus into a composition.
  - An actionable control ignores pointer and key input for 500 ms (proposal) after any update to it, its ancestors or its layout box. It also ignores input while off-screen (IntersectionObserver) and while any host overlay is open or closed less than 500 ms ago.
  - "Covered" is decidable without engine occlusion APIs, because the catalog has no overlay or positioning (S8), so only host chrome can cover a control. Engine occlusion signals such as IntersectionObserver v2 are not relied on, because their support across WebView2, WKWebView and WebKitGTK is [UNVERIFIED].
  - Trusted confirmations arm after 500 ms. A press that started before arming is ignored. Allow is never default-focused, and Enter never activates it.
  - Each surface has its own error boundary. Host chrome and the stop control sit outside every surface subtree, and a surface that throws twice is replaced by its `textFallback`.
- *Control (Gateway):* the action carries `dewee_revision` and `sourceComponentId`. The Gateway rejects the action if the revision is not current, or if the component's `bindingDigest` differs from the one at the revision the host rendered.
- *Enforced at:* host runtime, Gateway contract.
- *Denial:*
  - Early input is dropped silently and counted.
  - A stale action returns `EFFECT_DENIED`, reason `stale_revision`. The host re-renders, and the user clicks again.
- *Test:*
  - An agent update that swaps a button under a pending click, and Enter right after the swap: no effect.
  - A double-click whose second press lands on a newly opened Allow: not allowed.
  - A synthetic `dispatchEvent` click is ignored.
  - A replayed action with an old revision is denied.
  - A throwing widget leaves the stop control usable.

**B9. Publishing leaks.**
- *Control:* publishing produces a template, never a copy.
  - The Gateway strips all data.
  - Every workspace-scoped reference (tool, agent, room, resource, attachment, member) becomes a typed placeholder `{dewee_placeholder:{kind, label}}` (proposal). The installer resolves it through an entity picker in their own workspace.
  - The publisher previews every remaining literal string before submitting. A workspace admin approves before the composition leaves the workspace, and Dewee review applies to the community catalog as decided.
  - Reviewers see only the template.
- *Enforced at:* Gateway contract (publish route).
- *Denial:* without preview confirmation and admin approval, publish is refused. A placeholder that cannot be resolved blocks install with a named reason.
- *Test:*
  - A composition with a customer name in a `Text` literal and a room id in a `navOpen` ref: the published artefact holds a placeholder for the ref, and the literal shows in the preview.
  - No data model is present.
  - Installing on another workspace asks for the ref.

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
- *Control:* the Gateway ignores `action.timestamp` and stamps the time itself. `dewee_idempotencyKey` is scoped to (principal, `surfaceId`, revision, `componentId`), and keys are kept at least 120 s. `outcome_unknown` is resolved by a reconcile read before any retry. At dispatch, confirm, resume and result, the Gateway rechecks the flag and kill switch, the catalog and composition denylist, membership and personal-DM status (S10), and the tool definition digest.
- *Enforced at:* Gateway contract. *Denial:* a key reused with a different body returns 409; a failed recheck returns `EFFECT_DENIED`; nothing is re-sent automatically.
- *Test:* cross-user key reuse; a body change gives 409; a flag flipped between confirm and resume is denied; a forged timestamp has no effect on ordering.

**S2. Numeric caps (proposals; final values from staging).**
- *Control:* at most 500 nodes counted after template expansion; an acyclic, single-parent graph at most 16 deep; a model of at most 256 KiB per surface, path depth at most 12 and strings at most 8 KiB; expression nesting at most 4; at most 8 open surfaces per principal per room and 50 retained revisions; `updateDataModel` at most 10/s per surface, coalesced. The per-surface error boundary is in B8.
- *Enforced at:* Gateway contract (compile and write), then host runtime. *Denial:* the Gateway refuses with `VALIDATION_FAILED`; the host shows `textFallback`.
- *Test:* each cap plus one fails, including a template that expands past 500 nodes and a cycle through `{componentId, path}` children.

**S3. `navOpen`.**
- *Control:* the target is `{ref}`, a typed in-app reference the Gateway resolves against the viewer's ACL, or `{url}`. A URL is refused when any of these holds:
  - it is not `https`;
  - its origin is an identity endpoint the Gateway knows: Dewee SSO and every configured connector IdP, covering their authorize, token, device-grant and verification pages;
  - it carries a credential-shaped query parameter: `code`, `token`, `access_token`, `id_token`, `client_secret` or `password`.

  The Gateway maintains the list, and the host applies the copy it reads. An allowed URL opens in the external browser (on web, a `noopener` tab) only after a user-initiated host-chrome confirmation (docs/MCP.md). The confirmation shows the full URL with the full origin prominent, in both Unicode and punycode forms when they differ, and flags query strings built from data. The main WebView never navigates. All checks run at click time.
- *Enforced at:* signed catalog (argument schema), Gateway contract (identity-endpoint list, ref resolution, recheck at dispatch), host runtime (confirmation). *Denial:* `EFFECT_DENIED` with reason `nav_refused` (proposal); the host shows the named reason and opens nothing.
- *Test:* each of these is refused or flagged:
  - `javascript:` and `http:`;
  - the SSO authorize page and a connector IdP's device-verification page;
  - an otherwise allowed URL with `?access_token=` or `?code=`;
  - a homograph host;
  - a data-built query.

  In every case, the main WebView's location never changes.

**S4. `mediaPlay` (images only in the first slice).**
- *Control:* `mediaRef` is an attachment id, never a URL. Each fetch is authorized per viewer and per requester, through the dewee#3234 pipeline (sniff, re-encode, strip metadata). Only still PNG, JPEG and WebP up to 40 MP (proposal) are accepted; SVG, animation, audio and video are refused. Nothing loads before the gesture: the media widget shows a placeholder until `mediaPlay`.
- *Enforced at:* signed catalog, host runtime, Gateway contract. *Denial:* `EFFECT_DENIED`, reason `media_unsupported` or `not_authorized` (proposals).
- *Test:* an SVG, an animated WebP, a URL and another room's id are refused; no network request happens before the click.

**S5. `textFallback`.**
- *Control:* it is posted with a non-user author kind (dewee#3434), with no mentions, triggers or unfurls. It is shown only where the composition cannot render, labelled as agent-written, and never quoted in a consent or confirmation. The Gateway mints the "Open in Dewee" link.
- *Enforced at:* Gateway contract, host runtime. *Denial:* a `createSurface` without `textFallback` fails compile.
- *Test:* a fallback containing "@member" and a URL pings no one and unfurls nothing; a confirmation never contains fallback text.

**S6. Published-composition integrity.**
- *Control:* on open, the host verifies the signature, the digest and the review scope (D23 answer 3), as in B6. The Gateway checks the denylist on every effect. An edited copy loses its signature and becomes a personal copy. A host provenance frame names the source, and a workspace or self-hosted review is labelled "Reviewed by {workspace}", never "official".
- *Enforced at:* signed catalog, host runtime, Gateway contract. *Denial:* an invalid signature renders it as an unsigned personal copy with no "always allow"; a denylisted digest shows `textFallback` and denies effects.
- *Test:* a one-byte edit drops the signature; a revoked digest stops effects at the next recheck.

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
- *Control:* the Gateway rechecks it at surface create, every read (`query`, `live`, read `toolCall`), every effect, every confirmation skip and every grant use. If the room becomes shared, its lane-3 surfaces freeze: effects are denied, only the original requester is served the surface, and other members see `textFallback`.
- *Enforced at:* Gateway contract. *Denial:* in beta, a create in a shared room is refused with reason `room_not_personal`; a frozen surface's effects return `EFFECT_DENIED`.
- *Test:* a member joins between confirm and dispatch, and the effect is denied; the new member never receives the surface.

**S11. Trace.**
- *Control:* every link of the chain gets a span (span names are proposals): the authoring run, `composition.revision`, `composition.action` (the gesture), `composition.effect`, `composition.consent`, `composition.result`, and `composition.refusal`, which covers compile errors, stale and dwell rejects, and denials. Spans carry only bounded keys: `surfaceId`, revision, `componentId`, `bindingDigest`, function, tool reference and digest, outcome, reason, and an HMAC of the value digest. Values, labels and `textFallback` are never recorded.
- *Enforced at:* Gateway contract; the host reports dwell-reject counts only. *Denial:* not applicable; refusals are recorded like successes.
- *Test:* a denied effect leaves a refusal span with no value; the same records appear in RGD, CCP and API/CLI traces.

## 5. NIT findings, flags, rollback and order

**NITs.** N1: the PRD text ("snapshot or patch", dotted names) is fixed in the gate-6 docs PR (§6). N2: the contract and fixtures pin A2UI `9319ced`. N3: the tool digest is its own argument, `toolCall{name, digest, arguments}` (argument names are proposals). N4: see the table in B4.

**Flags.** Lane 3 ships dark behind its own capability flag; the capability-id lane proposes the id, and none exists today. The parent chain runs through the Apps host, the kill switch wins at every level, and a tenant may only narrow. The Gateway enforces DM-only, not the client.

**Rollback.** Turning the flag or the kill switch off stops effects at the next recheck (S1) and renders every surface as `textFallback`. Compiled bindings and data follow room retention. Denylisting a catalog or composition digest is the targeted rollback.

**Order and ownership.** The Gateway half (compile, envelope, effect engine, scopes, grants, publish) belongs to dewee#3419, or to issues opened there after gate 4 closes. The host half belongs to a future core-catalog renderer lane in app-core. Both wait for this note's re-QA.

**Test layers.** Unit: compiler fixtures and the host renderer. Integration: both hosts against clearly marked Gateway fakes. Gateway: denial, revocation and concurrency paths. End to end: a personal DM on web/PWA and on desktop WebView2, WKWebView and WebKitGTK. None of these tests has been run; they are specified only.

## 6. Follow-up docs change (gate-6 docs PR; not in this PR)

- PRD "Beta DONE (option A)": lane 3 is personal-DM-only in beta. Shared rooms follow an independent re-QA.
- The D23 amendment gains a fifth reversible point: lane 3 is DM-only in beta, and agent writes to its own surface are output (U1).
- The PRD "always allow this tool in this app" becomes "always allow this control", keyed on the binding digest (B5).
- The PRD names the signing-key split (U2), including the separate Dewee composition-publishing key.
- Final values for every limit and delay (S2, B8, B10, S4), from staging measurements; until then each stays a proposal.
- N1: "snapshot or patch" becomes `updateDataModel` path and value, and the dotted effect names become the dewee#3419 names.

## Dependencies

There are no open design questions. The hosted-deployment signing key (U2), the `navOpen` refusal list (S3) and the treatment of limits were decided on 2026-12-02 under the mini-app delegation, and the owner can reverse them. Limits and delays stay proposals until staging, as listed in §6.

B3 and S5 depend on dewee#3434 adding a non-user author kind, and S4 depends on the dewee#3234 attachment pipeline. Until those land, the matching controls cannot ship.
