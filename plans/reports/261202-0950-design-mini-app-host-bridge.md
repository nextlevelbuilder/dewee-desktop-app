# Mini-app ↔ host bridge: agent control, chat output, tools and media

> **ON HOLD.** The owner is reviewing the broader mini-app direction. This note is a design only: do not merge it, do not open a PR to dev for it, and do not open implementation issues from it. The bridge is not recorded in DECISIONS.md D23 or in the keep-all waves. Nothing here is implemented, and every upstream route, event and field name is a **proposal**, not an existing contract.

Date: 2026-12-02 (Asia/Saigon). Revised the same day after the security QA review of this design (8 BLOCKER, 11 SHOULD, 6 NIT), and after the owner's decision on shared rooms (§12). Client issue #151, Gateway issue dewee#3419. Builds on the #93 nonce bridge (`packages/app-core/src/features/apps/panel/bridge.ts` on `feat/apps-content-origin`, #133) and `contracts/app-view/`. §13 maps every review finding to its resolution.

**Owner (verbatim).** "Mini-app và Tauri app nên có thể giao tiếp được với nhau, vd như cho phép dewee agent điều khiển mini-app, hoặc mini-app trả ngược kết quả phản hồi vào phần chat của Tauri app,..." and "Giao tiếp của Mini-app và Tauri app cần hỗ trợ cả multi-media nữa".

**Fixed by the coordinator.** JSON-RPC over the #93 postMessage bridge, aligned with MCP Apps; no Tauri IPC (the #134 invariant and escape test stay). The host (React app-core) is the only broker; every native or Gateway call is host-side. Media flows both ways as MCP content blocks; the frame keeps `connect-src 'none'` and never captures camera or microphone.

## 1. Spec baseline (checked 2026-12-02 against `ext-apps` raw `apps.mdx`)

| Item | Status |
| --- | --- |
| Stable `2026-01-26`: `ui/initialize`, `ui/message`, `ui/update-model-context`, `ui/open-link`, `ui/request-display-mode`, `tools/call`, `resources/read`, `ping`; notifications `initialized`, `size-changed`; host→view `ui/resource-teardown`, `ui/notifications/tool-input`, `tool-input-partial`, `tool-result`, `tool-cancelled`, `host-context-changed` | Verified |
| `_meta.ui.visibility` `["model","app"]`: host MUST reject app `tools/call` for tools without `"app"`, and MUST NOT list tools without `"model"` to the agent | Verified (stable) |
| `appCapabilities.tools {listChanged}` | Declared in stable, but no host→view method is defined there |
| Host→view `tools/list` and `tools/call` (app-registered tools), `notifications/tools/list_changed`, `ui/download-file`, `ui/notifications/request-teardown`; "registrations not persisted across sessions" | **Draft only.** Our use is a proposal behind its own flag |
| `ui/message` params `{role: "user", content: {type: "text", text}}`, a single text block; host "SHOULD keep the role" | Verified. **We deviate**: the role is ignored (see §4.C) |
| `ui/update-model-context {content?: ContentBlock[], structuredContent?}`, last write wins | Verified |
| Sandbox: the spec asks for `allow-scripts allow-same-origin` on the proxy; our inner view frame is `allow-scripts` only (stricter) | Verified; kept |
| Origin checks, rate limits, `ui/message` consent | Not specified; ours are stricter |

Binary media in `ui/message` and Transferables are not in either spec. They are Dewee extensions (proposal), negotiated as `hostCapabilities.experimental["dewee/media"]`.

## 2. Message catalogue

V = view (app), H = host. Limits are proposals; the two marked † exist in the #133 bridge today (`maxMessageChars = 64_000`, `maxPerSecond = 60`).

| Dir | Method | Schema sketch | Limits | Errors |
| --- | --- | --- | --- | --- |
| V→H | `ui/initialize`, `ping`, `ui/notifications/initialized`, `…/size-changed` | as #133 | 64,000 chars †, 60 msg/s † | as #133 |
| H→V | `ui/notifications/tool-input` / `-partial` / `tool-result` / `tool-cancelled` | stable shapes; only for the tool call this instance was opened for (G5a, #7) | host→view, not screened; result ≤ 256 KiB | none (notification) |
| H→V | `tools/call` (draft) | `{name, arguments}` → `CallToolResult` (the view's reply) | args ≤ 64 KiB; reply ≤ 60,000 chars, more as a media handle; deadline 30 s, cap 120 s; 1 in flight per tool | `not_declared`, `timeout`, `cancelled` |
| H→V | `tools/list` (draft) | → `{tools}`; the host reads only which reviewed names are present. Descriptions and schemas from the frame are discarded (§4.B) | ≤ 50 tools | extra tools dropped and counted |
| V→H | `ui/message` | stable `{role, content: {type: "text", text}}` accepted; `content` as a `ContentBlock[]` is the Dewee extension; `role` ignored | text ≤ 8 KiB, ≤ 4 media blocks; 6/min per instance | `denied`, `approval_declined`, `rate_limited`, `too_large`, `busy` |
| V→H | `ui/update-model-context` | `{content?: text blocks only, structuredContent?}` | ≤ 16 KiB; coalesced to 1/s; last write wins | `too_large`, `unsupported_media` |
| V→H | `tools/call` | `{name, arguments}` | args ≤ 64 KiB; 30/min, 4 in flight | `not_declared`, `denied`, `approval_required`→pending, `approval_declined`, `busy`, `outcome_unknown` |
| V→H | `x-dewee/media/put` (proposal) | `{mimeType, name?, bytes: ArrayBuffer}` → `{uri: "dewee-media:<handle>"}` | ≤ 10 MiB per file; 50 MiB and 20 files per session | `unsupported_media`, `too_large`, `quota` |
| V→H | `x-dewee/media/pick` (proposal) | `{accept: mime[], multiple?}` → `{items: [{uri, mimeType, name, size}]}` after a trusted picker | 1 trusted prompt open per instance | `cancelled`, `busy` |
| V→H | `x-dewee/media/get` (proposal) | `{uri}` → `{mimeType, bytes: ArrayBuffer}` | handle-bound, single use | `not_found`, `expired` |
| V→H | `x-dewee/media/capture` (proposal) | `{kind: photo\|audio\|video, maxSeconds ≤ 120}` → `{uri}` after trusted capture UI | 1 trusted prompt open per instance | `cancelled`, `denied`, `busy` |
| H→V | `ui/resource-teardown` | `{reason}`, with a host-issued correlation id | host waits ≤ 2 s, then removes | n/a |

**Content blocks** follow MCP: `text`, `image` and `audio`, `resource` and `resource_link`.
- Inline `image` and `audio` blocks (`data` base64, at most 32 KiB decoded, so the message fits the 64,000 budget screened before the method is known) are never stored or forwarded as inline bytes. The host decodes each one and sends it through the same pipeline as `media/put` (§4.E); the declared `mimeType` is ignored everywhere. The resulting `app_output` stores text plus attachment ids only. Until the media flag is on, inline binary blocks are refused with `unsupported_media`.
- `resource_link` and `resource` are accepted only when they name a `dewee-media:` handle minted for this instance. Every other URI scheme (`https:`, `ui:`, `file:`, `data:`, `blob:`) is refused by the host and again by the Gateway (§4.C).

**Errors returned to the frame** carry only the typed code in JSON-RPC `-32000` `error.data.code`; unknown methods keep `-32601`. The host never passes through Gateway message text, trace ids or internal detail. `denied` versus `approval_required` lets an app learn whether the user may call a declared tool; that is accepted and documented, because the set of tools is already bounded by the reviewed manifest.

**Not in the catalogue.** `ui/open-link`, `ui/download-file` and `ui/request-display-mode` answer `-32601`. They stay out until #7 defines them with a trusted confirmation that shows the full URL, as docs/MCP.md requires, because each is network egress around `connect-src 'none'`.

**Required changes to existing contracts** (owners named):
- **Proxy screen (#93 lane).** `proxy.html` relays `{session, message}` with no size check, so a view can force two structured-clone copies of a huge payload before the host screens it. `proxy.html` therefore needs a screen: before relaying, it checks the total `ArrayBuffer` `byteLength`, string lengths and a rolling per-second byte budget, and drops and counts oversize messages. The host keeps its own screen as the second layer. #134 embeds the same bytes.
- **Host screen (#93 lane).** `screenMessage` (#133) rejects a `Blob` as malformed and counts `ArrayBuffer` bytes against the 64,000 budget. Add a separate media budget for the `x-dewee/media/*` methods only. Accept `ArrayBuffer` only; an app converts a Blob with `blob.arrayBuffer()`, so the host sizes and sniffs synchronously.
- **Reply correlation (#93 lane).** The bridge returns early on any message without `method`, so view replies are dropped today. Flow B needs host-issued ids from one correlation table, each answered once; unknown, duplicate and late ids are refused and tested. Teardown uses an id from the same table instead of the fixed `"teardown"`.
- **`blob:` in the view policy (#93 and #134).** The view policy is `img-src data:; media-src data:`. Adding `blob:` to `img-src` and `media-src` is acceptable under the six conditions in §8.1, and ships only with `apps-bridge-media`.
- `hostCapabilities` stays `{}` until a capability is live; each one is advertised only when its flag is on.

## 3. Session lifecycle

1. **Mount.** The panel opens for one install in one room or session. The host checks the client id and the server flag. When **any** bridge flag is on, it registers an **instance** with the Gateway (`POST …/apps/{install_id}/instances {room}` → `{instance_id, lease_s}`, proposal). The Gateway checks membership, the active install, the room binding and the flags at register. Flows B to E all bind to this `instance_id`; with every bridge flag off, nothing is registered and the bridge offers only the #133 methods.
2. **Ready and nonce.** As in #133: the proxy is ready, the host mints a 32-byte session and sends the view; it then waits for `ui/initialize` and `initialized`. Nothing is sent before `initialized` (spec MUST). The session value is the proxy's proof of origin and **never leaves the client**: it is not sent to the Gateway or written to logs or traces. Server requests bind with `instance_id`.
3. **Live.** The host renews the lease while the panel is visible and the bridge is live. Every request is bound to (workspace, room, install, instance). Each renewal rechecks membership, binding and flags; the lease length (proposal: 60 s) is the upper bound on revocation latency for client-only methods (§8).
4. **Supersede and expiry.** Under newest-wins, a renewal by an older instance returns `instance_superseded`. Supersession or lease expiry is a full client teardown (step 5); the old panel shows "Open here" and does not re-register on its own. A reopened panel gets a new nonce and a new instance id.
5. **Teardown.** Closing the panel, switching room or workspace, sign-out, unload, revoke, a flag turning off, supersession, lease expiry, or the view navigating:
   - send `ui/resource-teardown`, then accept only its reply; any other V→H message is dropped;
   - bump the bridge generation: every async completion checks the generation, and a late result (for example a Gateway POST that resolves after dispose) is dropped and counted;
   - abort owned in-flight work: H→V calls end as `cancelled`, or as `outcome_unknown` for `write`-class calls already delivered;
   - dismiss any open trusted prompt for the instance; a click that lands after teardown or a room switch fails closed;
   - revoke the session's media handles and drop draft tool registrations;
   - report bounded violation counts (§7), delete the instance, then dispose the bridge. The Gateway also expires the lease and refuses any later ack, result or resume for the instance.
6. **Reopen.** Nothing resumes: old handles, registrations and pending calls are gone, and authority is checked again. A `write` that was in flight at close still surfaces its outcome later in the run or the room through the reconcile read (§4.B), as "Outcome unknown, check before retrying".

## 4. Flows

**A. Agent → server tool with a UI (stable; owned by G5a #7 and dewee#3232, not by #151).** The Gateway runs the MCP server tool. The run stream's `tool.call` and `tool.result` events (`packages/core/src/protocol.ts:102-103` on this branch) carry the UI resource reference. The host forwards `tool-input` and `tool-result` to the instance opened for that call. #7 also owns the generic host methods (`tools/call` to the view's own server, `resources/read`). #151 adds B–E on top.

**B. Agent → app-registered tool (draft; new upstream semantics).**
- **Tool definitions come from the review, not the frame.** The agent sees an app tool only when the reviewed manifest declares it at the instance's running `version_digest`, the admin approved it in catalog review, the install is bound to the room, and the flag is on. The agent sees the manifest's `name`, `description`, `inputSchema` and `class` only. The frame's runtime `tools/list` contributes a presence bit per reviewed name and nothing else; its descriptions and schemas are discarded, never merged.
- **Approval pinned to a version.** The approval record is keyed on `(package, version_digest, tool, class, schema digest)`. At dispatch the Gateway requires the instance's digest to equal the approved digest. A package update tears down live instances on the old digest, and new or changed tools stay invisible until they are re-approved.
- **Namespacing.** The agent sees app tools as `app.<install-slug>.<tool>`, so an app cannot shadow a built-in tool or another install's tool.
- **Requester binding.** The target is the instance of the member whose own credential-verified turn started the run. A synchronous child delegation inside the same turn inherits that requester. Async tasks, scheduled continuations, runs resumed after a restart, system and background runs, and channel runs whose user comes from a contact link are refused with `requester_unverified`.
- **Shared rooms: consent before every agent-driven call (owner decision, §12).** A room is *personal* when its only human member is the requester and the agent is the other party; every other room is *shared*. The Gateway decides this at dispatch, not the client.
  - In a shared room, before any `app_tool.call` is emitted, the Gateway emits `app_tool.consent_requested {call_id, tool, class, argument summary, expires_at}` (proposal) on the **requester's private stream only**. The host shows it as trusted host chrome, outside the frame, with the reviewed app name and icon, the tool, the class, a summary of the arguments, and the line "The result can appear in this room's conversation."
  - The requester's Allow mints a consent through `POST …/app-tool-calls/{call_id}/consent` (proposal). The Gateway binds the consent to `(verified requester, install, version_digest, tool, SHA-256 of the canonical arguments, call_id)`, makes it single-use, and expires it after 60 s (proposal). There is no "allow for this session": every read asks again, and a `write` asks too, in the same prompt as its approval (writes: provisional answer 2, §12, beyond the owner's wording, pending confirmation).
  - Denial returns `consent_declined` to the agent, and expiry returns `consent_timeout`. Both are typed refusals, and the app is never called.
  - Other members see only the non-sensitive status "Waiting for {requester}" and then the agent's reply; they never see the arguments or the raw result in the run timeline.
  - In a personal room, reads need no consent, and writes follow the approval policy as before.
  - **Order of checks.** The Gateway first checks that the requester has a current instance. With no panel open the call ends as `app_not_open` (below) and no consent prompt is shown. Only then, in a shared room, does it ask for consent.
  - **Room changes type mid-call.** At ack and at result the Gateway re-evaluates the room type. If a call dispatched without consent in a personal room finds the room shared, the result is not released into the run: the agent gets the typed refusal `consent_required`, and for a `write` the outcome is reported only to the requester. The agent may call again, which then asks for consent.
- **Delivery.** It follows dewee's existing connected-browser relay pattern (details on dewee#3419). After consent (shared room) or directly (personal room), the Gateway emits a typed `app_tool.call {call_id, run_id, install_id, instance_id, tool, class: read|write, arguments, deadline}` (proposal) on the stream of the **one** current instance registered by the requester for that room. The newest registration wins (multi-tab, multi-device).
  - It is sent once and never re-sent.
  - The client must ack within 5 s, or the call fails as `app_unresponsive` (not executed). The host acks only after the view is `initialized`, and posts the `tools/call` to the view only after its own ack succeeded and only when the event's `instance_id` equals its live instance. It never delivers from history, a reconnect replay, or another tab's event.
  - After the ack, a lost result is `outcome_unknown` for `write` and `timeout` for `read`.
  - The result returns by `POST …/app-tool-calls/{call_id}/result` (proposal) with an `Idempotency-Key`. A reconcile read, `GET …/app-tool-calls/{call_id}` (proposal) → state and outcome, lets the host and the agent check `outcome_unknown` before any retry.
- **No panel open.** The call returns at once with a typed refusal `app_not_open` (nothing waits). The requester's clients get `app_tool.open_requested`, emitted only for an install bound to that room, and show a trusted "Open {app}" chip in the run. The chip renders only from that typed event, styled so agent Markdown cannot imitate it. Clicking it is the consent to open; the agent may call again on a later turn. The app is never opened automatically.
- **Untrusted result.** The app's result reaches the agent as untrusted tool output, the same boundary as C. Inline binary blocks in the result are refused (§2).

**C. App → chat.**
- **`ui/message`.** The host shows a trusted native preview, "{App} wants to post", with Post, "Post and ask {agent}" and Discard. Shared rooms always confirm.
- **The personal-DM skip.** In a personal DM with an agent, the user may choose "don't ask again for this panel" (coordinator decision 4). The skip covers only a plain text Post. It never covers "Post and ask", tool writes, capture or pick, and is reset when the panel closes. Every post that carries media shows the preview, including in a personal DM; the skip covers text-only posts (provisional answer 1, §12, pending owner confirmation).
- **Posting.** It posts through `POST …/app-messages` (proposal) as the typed kind `app_output`, attributed `{install_id, package, version digest, posted_by: user}`. It is never `user` or `system`. Each post carries a Gateway-minted `confirmation_id` (single-use, short expiry, bound to `(principal, instance_id, room, SHA-256 of the canonical content and attachment ids)`), or the mode `dm_session_skip`. The Gateway refuses `dm_session_skip` unless the room is still a personal DM between the poster and the agent when the post is stored.
- **Inert output.** The Gateway excludes the `app_output` kind from mention, keyword and trigger parsing; from notification fan-out beyond the normal new-message notice; and from automations and channel mirroring, unless a channel adapter renders it as labelled app data. Text renders as plain text, or as restricted Markdown with no images, no raw HTML and no autolinks. Nothing in `app_output` is unfurled. A post starts no run; "Post and ask" is the user's own turn, with the output attached as quoted, untrusted app data.
- **`ui/update-model-context`.** It goes only to the requester's private context for this room, never into room history. It accepts text and `structuredContent` only. It is wrapped as quoted, untrusted app data with provenance, the same as `app_output`. The requester sees an "App context attached" chip that opens the exact content the agent receives. When a run consumes the stored context, the Gateway rechecks the flag, instance liveness and install binding; context from a dead instance is never injected. Last write wins, and the context is dropped at teardown.
- **App context in shared rooms (context consent, proposal).** Stored app context is app data that a public reply can disclose, so in a shared room it is injected only with the requester's consent, to the same standard as flow B. When a requester's run would consume stored context, the Gateway emits `app_context.consent_requested {run_id, install, bytes, expires_at}` (proposal) on the requester's private stream; the host shows it as trusted chrome with the app name and the "App context attached" content. Allow mints a consent bound to `(verified requester, install, version_digest, run_id, SHA-256 of the stored context)`, single-use, 60 s expiry. Without it (declined, timed out, or the context changed after consent) the run proceeds **without** the app context and the agent is told `app_context_withheld`. Enforced by the Gateway when the run consumes the context. The owner's decision names agent reads, so applying it to app-pushed context is beyond the owner's wording (provisional answer 2, §12, pending confirmation).

**D. App → tools.** The host forwards to `POST …/apps/{install_id}/tool-calls` (proposal) with an `Idempotency-Key`. The Gateway resolves `(server id, tool name)` from the manifest, never from a bare name supplied by the frame, and enforces the intersection in §6.
- **Agent-driven calls (causal binding).** While an agent → app call is in flight on the instance (from dispatch to result, plus a 5 s grace period, proposal), every app-initiated call carries that `call_id`. The Gateway checks it against **requester ∩ agent delegation ∩ manifest ∩ admin approval** and audits it with `initiator: agent_via_app`. The catalog review marks each tool "callable by the app while agent-driven"; the default is no.
- **Sensitive calls.** A call is sensitive when it is a `write`, or when its arguments leave the workspace: a remote or third-party connector, search or fetch. A sensitive call returns `approval_required` with a Gateway-minted `interaction_id` (single-use, short expiry, bound to `(principal, instance_id, room, tool, SHA-256 of the canonical arguments)`). The host shows trusted native confirmation with the arguments, then resumes. **Resume runs the stored request** and never accepts new arguments.
- The frame never sees a token, a URL or an approval control.

**E. Media.**
- **App → chat.** `media/put` and inline blocks put bytes in the host's session store, where the host sniffs the MIME (not the declared type) against an allowlist, then parses dimensions, frame count and duration from the header before any decode. The **Gateway re-sniffs**, strips metadata, checks size, quota and scan, and returns an attachment id that the `app_output` message references. The upload happens only on Post; staged uploads that are never posted expire. If the scan is asynchronous, the Gateway rechecks membership, install binding and the flag when the post is published.
- **Allowlist.** The first media slice is images-only (provisional answer 3, §12, pending owner confirmation). Images: PNG, JPEG, WebP, GIF, re-encoded on the Gateway, which removes EXIF, XMP, PNG `tEXt`/`eXIf` and similar chunks. Audio and video (MP3, M4A/AAC, Ogg/Opus, WAV, MP4, WebM) are accepted only once the Gateway remuxes or strips their metadata (ID3, Vorbis comments, MP4 location atoms); until then they are refused. PDF stays off until #3234 scanning is verified, and is then served only as a download (`Content-Disposition: attachment`, `nosniff`, fixed type), never rendered in the host preview or inline in chat. Plain text and CSV are always served as `text/plain; charset=utf-8` or `text/csv` with `nosniff` and download disposition; CSV is download-only. SVG and HTML are not on the list.
- **File names.** App-supplied names have bidi and zero-width characters stripped and a length cap; the extension comes from the sniffed MIME.
- **Host preview.** The preview never decodes app bytes on the host's main thread. The host refuses anything above the pixel or frame cap from the header parse, and decodes previews in a worker (`createImageBitmap` with `resizeWidth`) or inside the sandbox origin.
- **Chat → app (grant-gated).** The Gateway mints an **app media grant** `(instance_id, attachment_id, principal, expiry)` only from the trusted picker's selection, or from a per-attachment trusted approval that names the file and the room. The app read route requires that grant, and the attachment must belong to the instance's room. Attachment references inside agent-supplied arguments are never resolved automatically; each one prompts per file. There is no silent read of room media. The grant-gated read serves only attachments that went through the dewee#3234 pipeline (sniffed, metadata stripped). Older chat attachments stored through the existing media route are refused to apps (`unsupported_media`) until they are reprocessed, because that route does not sniff or strip (§11).
- **Capture.** Capture in the frame is impossible: deny-all `permissions-policy`, no `allow-*` beyond scripts. `media/capture` runs host-side native or browser capture after consent, then returns a handle, and goes through the same pipeline.
- **Handles.** `dewee-media:<128-bit random>` is bound to (workspace, room, install, instance, direction) and expires at teardown or after 10 minutes. `get` is single-use; a handle is never a URL.

**Bridge hygiene (all flows).** At most one trusted prompt is pending per instance; later requests get `busy` and are not queued. After a decline or cancel, prompts back off exponentially, and after 3 declines they are suspended for the rest of the panel session. The Confirm button arms only after it has been visible for about 500 ms and the pointer has moved. Prompts render outside the frame, or as a modal over a frame made inert, and show the reviewed app name and icon.

## 5. Threat model

| Threat | Mitigation |
| --- | --- |
| Malicious app | Opaque origin, `connect-src 'none'`, no IPC (#134 proof); method allowlist; manifest-bounded tools; Gateway-side enforcement; per-instance rate and size caps; egress methods out of the catalogue |
| Tool poisoning (frame rewrites a tool's description or schema; an update flips its class) | Agent sees reviewed manifest fields only; approval keyed on version and schema digest; update tears down old instances (§4.B) |
| Malicious agent output (a prompt asks to drive an app into a write) | App tool `write` class goes through the Gateway's approval policy; arguments are schema-validated; results go to the view as data only |
| Shared-room disclosure (another member steers the agent into reading the requester's app) | Requester consent before every agent-driven call in a shared room, bound to requester, tool and argument digest, single-use; others see status only (§4.B) |
| Confused deputy, app side (the app borrows the user's power) | App-initiated calls run as **user ∩ manifest ∩ admin approval ∩ room binding**, never the agent's delegation |
| Confused deputy, agent side (the agent borrows the user's power through the app) | Agent-driven app calls run as **requester ∩ agent delegation ∩ manifest ∩ approval**, causally bound by `call_id`; catalog default "not callable while agent-driven"; sensitive calls confirm with arguments (§4.D) |
| Egress through a declared tool's arguments | Calls whose arguments leave the workspace are sensitive and confirmed with the arguments shown (§4.D) |
| Approval or confirmation swap and replay | Gateway-minted single-use ids bound to an argument or content digest; resume runs the stored request; DM skip checked by the Gateway (§4.C, §4.D) |
| Forged or replayed tool result | Caller must be the requester and the current instance; state CAS; deadline; client delivers only after its own ack (§4.B, §6) |
| Replay | Per-document nonce; per-instance ids; call ids single-use; `Idempotency-Key` scoped to `(principal, route, key)` with a body hash; `outcome_unknown` never re-sent |
| Prompt injection through app output or app context | `app_output` and app context are never instructions; quoted with provenance; no auto-run; excluded from mention and trigger parsing; `ui/message` role ignored |
| Zero-click exfiltration through rendered output | No images, autolinks, raw HTML or unfurls in `app_output`; only `dewee-media:` handles accepted as resources |
| Cross-room or cross-workspace leakage | Instance, handles, grants and context bound to workspace and room; the room binding is rechecked per call; context and handles are dropped on switch; other members' panels never receive a call |
| Denial of service | Proxy and host screens; 60 msg/s; per-method caps; media byte budgets; bounded in-flight calls; deadlines; lease expiry; Gateway per-user and per-install rate limits |
| Prompt fatigue, timing clickjacking, spoofed dialogs | One pending prompt per instance; back-off and suspension; delayed arming; prompts outside the frame with the reviewed name and icon |
| Polyglot file (e.g. JPEG+ZIP, HTML in PNG) | Sniff the bytes, then re-encode images on the Gateway; serve with `nosniff` and a fixed content type; no SVG or HTML |
| Decompression bomb | Header parse of dimensions, frames and duration before any decode, on the host and the Gateway; pixel cap (e.g. 40 MP); off-main-thread preview |
| Oversized Transferable | Proxy screen before relay, host screen second; per-session budget; refusal with no partial store |
| Handle or grant replay across rooms | Binding tuple checked on every use; single-use `get`; grants room-bound with expiry; revoked at teardown and room switch |
| Metadata leak (EXIF GPS, author, device, video location) | Gateway strips or re-encodes on store (authoritative); formats it cannot strip are refused; tests assert no GPS or location survives in each accepted format |

## 6. Authority intersection at each side effect

All checks are on the Gateway unless the row says otherwise. "Membership" means membership of the room now.

| Side effect | Rechecked at |
| --- | --- |
| Instance register and renew | Flags; membership; install active and bound; lease current (renew from a superseded instance → `instance_superseded`) |
| Agent → app dispatch | Flag; verified requester (§4.B propagation rules); agent delegation; install active and bound; tool in the reviewed manifest at the approved digest; instance owned by the requester and current; shared room → a valid, unused requester consent for this call and argument digest; `write` → approval policy |
| Agent → app ack | Caller is the requester; `instance_id` is the dispatched, current instance; state CAS `dispatched → acked`; membership, binding, flag and digest; room type re-evaluated (shared without consent → `consent_required`) |
| Agent → app result | Caller is the requester; same instance, still current; CAS `acked → done`; before the deadline and not `outcome_unknown`; membership, binding, flag and digest; room type re-evaluated (shared without consent → result withheld, `consent_required`); idempotency key scoped to `(principal, route, key)`, a different body hash → 409, keys kept at least 120 s |
| App → server tool | Flag; the user's own permission for the underlying tool or connector; manifest ∩ admin approval ∩ visibility includes `app`; room binding; while agent-driven, ∩ agent delegation and the catalog's agent-driven mark; sensitive → `interaction_id` confirmation |
| Approval resume | The `interaction_id` is unused, unexpired and bound to this principal, instance and argument digest; the stored request runs, not new arguments; flag, membership and binding rechecked; the instance still exists |
| App message post | Flag; membership; install bound; `confirmation_id` valid and bound to the content digest, or `dm_session_skip` with the room still a personal DM; attachment ids owned by the poster and in the same room; inert-content rules; recheck at publish if the scan is asynchronous |
| Model context consumed by a run | Flag; instance live; install bound; shared room → a valid, unused context consent bound to requester, install, digest, `run_id` and the context's SHA-256, otherwise the run proceeds without it (`app_context_withheld`) |
| Media upload | Flag; quota; sniffed MIME; header caps; metadata strip; scan state (dewee#3234) |
| Media read by the app | Flag; a valid app media grant for this instance, attachment and principal; attachment in the instance's room; resource ACL (dewee#3114 gate) |
| Panel open (client) | Client id and server flag, for visibility only; authority is the Gateway's register check above |

## 7. Audit and trace

- **Gateway spans** (bounded keys only):
  - instance: `app.instance.register`, `renew`, `supersede`, `expire`;
  - flow B: `app_tool.consent`, `app_tool.dispatch`, `app_tool.ack`, `app_tool.result`, `app_tool.reconcile`, `app_tool.open_requested` and the chip-click open;
  - flows C and D: `app.message_post` with the confirmation mode `user` or `dm_session_skip`, `app.context_update` (bytes only), `app.tool_call`;
  - flow E: `app.media_upload`, `app.media_pick`, `app.media_capture`, and `app.media_read` with the grant source `pick` or `approved_input`.
- **Keys:** `install_id`, package version digest, tool, class, instance id, requester, initiator (`agent`, `app` or `agent_via_app`), causal `call_id`, consent or approval id, an HMAC of the argument or content digest (so an approval can be matched to what ran without storing the arguments), outcome, error code, bytes, sniffed MIME.
- **Never recorded:** arguments, message text, media bytes, file names, or the bridge session value.
- **Causal chain:** run → tool attempt → consent → dispatch → ack → result or outcome, plus approval and media children. Refusals, consent declines and timeouts, `outcome_unknown`, rate limits and teardown cancellations are recorded too.
- **Client refusals.** At teardown the host reports bounded violation counts per `(install, version_digest)` (floods, forged session, unknown methods, oversize drops): counts only, no payloads. In development builds `onViolation` also logs locally.
- **Parity:** the same records in RGD, CCP and `dewee traces`.

## 8. Capability ids and flags (proposals)

| Client id (added by the #111 lane) | Server child (proposal) | Covers |
| --- | --- | --- |
| none: flow A uses #7's Apps host id | dewee#3232 | Flow A |
| `apps-bridge-agent-tools` | `app_bridge_agent_tools` (dewee#3419) | Flow B (draft spec) |
| `apps-bridge-messages` | `app_bridge_messages` | Flow C, including model context |
| `apps-bridge-tool-calls` | `app_bridge_tool_calls` | Flow D |
| `apps-bridge-media` | `app_bridge_media` (also needs dewee#3234) | Flow E and the `blob:` view policy |

- **Parent chain and precedence.** `first_party_clients` → the Apps host (#7, dewee#3232) → each bridge child. A parent that is off disables every child below it; the kill switch at any level wins; a tenant may only narrow what the operator enabled. Throwing the Apps-host kill switch stops B to E.
- **Recheck points.** At register and renew, dispatch, ack, result, consent, approval resume, post and publish, upload, media read, and context consumption (§6).
- **Revocation latency.** Server-side side effects stop at the next check. Client-only methods (`media/pick`, `media/capture`, `media/get` from the session store, the preview) learn of a flag-off from the capability read (dewee#3366) or from the next lease renewal, whichever comes first, so the bound is the lease length. A flag turning off tears down the matching methods on open panels; they then answer `-32601`.

### 8.1 `blob:` in the view's `img-src` and `media-src`

Acceptable under these conditions, and not approved for shipping until each has evidence:
1. Only `img-src` and `media-src` gain `blob:`. It never enters `default-src`, `script-src`, `worker-src`, `frame-src`, `child-src`, `object-src`, `font-src`, `connect-src` or `form-action`, and `frame-src` stays `'none'` because the proxy's `postMessage(…, "*")` and single-load guard rely on it. Negative vectors in `vectors.json` fail if `blob:` appears in any other directive.
2. The change applies only to the view header, with the same bytes in every host (web, the dev server, #134's embedded proxy). The host page's own CSP does not change.
3. The host never dereferences a URL the view supplies (`blob:`, `data:` or other); previews and uploads use only bytes the host received and sniffed. The host never passes a host-origin `blob:` URL to the view.
4. Escape tests per engine with the bridge live (WebView2, WKWebView, WebKitGTK, Chromium, Firefox, Safari and iOS PWA): `blob:` images and media render; `blob:` script, worker, iframe and `<object>` are blocked; self-navigation to `blob:` or `data:` is blocked; `<a download href=blob:>` and `window.open(blob:)` neither download nor open; a cross-origin `blob:` image does not load.
5. No loosening to make it work: if an engine will not load `blob:` URLs minted in an opaque-origin sandboxed frame, fall back to `data:` under the inline cap. Never add `allow-same-origin` or widen another directive.
6. It ships with `apps-bridge-media`, behind the same flag.

## 9. Test plan

- **Unit (app-core).**
  - Method allowlist per enabled id; egress methods answer `-32601`.
  - Schema and size refusals; `role` ignored; typed error codes only, with no Gateway text.
  - `tools/list` presence-only: a frame-supplied description or schema never reaches the agent's tool list.
  - Handle binding tuple; single-use `get`.
  - ArrayBuffer budget; Blob refused; inline image blocks routed through the media pipeline, and refused with the media flag off.
  - Sniff allowlist with polyglot fixtures; header caps refuse a 65535×65535 PNG and a many-frame GIF before decode.
  - Teardown: only the teardown reply is accepted, late async completions are dropped by generation, open prompts are dismissed, and a click after a room switch fails closed.
  - Ack only after `initialized`; delivery only after a successful ack and for the live instance; a replayed or history event is not delivered.
  - One pending prompt per instance, back-off, suspension after 3 declines, delayed arming.
- **Integration (both host adapters, Gateway fakes clearly marked).**
  - Flag off; parent kill switch thrown while a panel is open; denied; `approval_required` → confirm → resume; declined.
  - Shared room: a non-requester member's message causes a read call, and nothing reaches the room without the requester's consent; consent declined and timed out return typed refusals; a consent cannot be reused or applied to different arguments.
  - Revoke mid-call; panel closed mid-call (`outcome_unknown` for `write`, no re-send, reconcile shows the outcome).
  - Reopen (new nonce, nothing resumes); room and workspace switch; supersession shows "Open here".
  - Two tabs (newest wins); a superseded instance's result is refused.
  - A read dispatched in a personal room whose result arrives after a member joins is withheld with `consent_required`; with no panel open, no consent prompt is shown.
  - Shared room: declining the context consent runs the agent without the app context.
- **Gateway (dewee#3419; every route here is a proposal).**
  - A result from a non-requester member, from a superseded instance, and after the deadline is refused.
  - Idempotency-key reuse across users and across bodies.
  - Resume with changed arguments, a reused `confirmation_id`, and a DM skip after a member joins are refused; "Post and ask" always prompts.
  - An update that flips a tool's class is not covered by the old approval.
  - The agent → app → read-tool chain under a narrower delegation is refused; an app call to an external connector prompts with the arguments.
  - An agent mention in `app_output` starts no run; a remote image or link URI is refused; inline binary in `/app-messages` (proposal) and in tool results is refused.
  - An agent-supplied attachment id is not resolved without a per-file approval; a grant for another room is refused.
  - Model context from a dead instance is not injected.
- **Escape-style (web real browsers per #93; desktop WebView2 harness per #134).**
  - The #134 probes re-run with the bridge live: no `invoke`, no `open_external`, no network.
  - Forged and stale session; a message from a replacement document.
  - An undeclared tool; `tools/list` outside the manifest; `ui/message` claiming `role: "system"`.
  - Flood beyond limits; a 200 MiB `ArrayBuffer` while host heap growth is watched (proxy drops it); a Blob.
  - `getUserMedia` and `fetch` inside the view; handle reuse after a room switch.
  - A PNG decompression bomb; GPS or location metadata in JPEG, PNG, WebP, MP4 and audio fixtures does not survive.
  - The §8.1 `blob:` matrix per engine.
- **End to end (staging, both hosts).**
  - The agent fills an app form and gets a result, in a personal DM and, with consent, in a shared room.
  - The app posts a chart image into a room, attributed, after confirmation.
  - The app calls a declared read tool, and a write tool that needs confirmation.
  - The user picks a chat image into the app.
- **Security QA scope.** A re-review of this revision, then sign-off of §5, §6, §8.1, the media extension methods and the `ui/message` role deviation, with evidence, before any id leaves `dark`.

## 10. Ownership and order

- **Order.** On hold (see the top). If the owner approves it, it comes after #134 and depends on #93 (#133) for the bridge, #7 for flow A and #121 for installs and bindings. No design-matrix row covers the bridge; it is a new owner request next to rows X12 (AGENT TOOL contribution), C44, X08, X13 and X27.
- **Server dependencies:**
  - dewee#3232 for flow A;
  - dewee#3419 for B–E, including consent, grants, reconcile and the inert `app_output` kind;
  - dewee#3233 for manifest tool scope, version-pinned review and the agent-driven mark;
  - dewee#3234 for the media slice only.
- **Client files:**
  - the Apps lane owns `features/apps/panel/bridge*.ts` after #93 releases `panel/*`;
  - the relay integrator adds the `ClientMethod` entries and the desktop commands;
  - `contracts/app-view/` changes, including the proxy screen and the `blob:` vectors, go through the #93 lane.
- **Sandbox origin.** No production sandbox origin is configured yet. Prefer a separate registrable site from the app, so the view does not share a renderer process or parent-domain cookies with the host. This belongs to #93 and #134 and is recorded here for their QA.

## 11. Assumptions and verification tasks

**Assumptions**
- Native rooms (dewee#3230) are not live yet. Until then, "room" means the existing chat session, and `app_output` must exist in both.
- The relay has no media route today; only auth, me, workspaces, agents, sessions and chat routes were found on dewee `dev` 1bf25fb7f.
- The existing chat media route does not meet the media rules above today; the gap and the reusable Gateway pieces are recorded on dewee#3419. Malware scanning on any media path is [UNVERIFIED].
- The client has no Markdown, autolink or unfurl renderer today: on this branch, a search of the `.ts` and `.tsx` sources under `packages/` for markdown, autolink, linkify, unfurl and remark finds nothing, and no package manifest depends on a Markdown or linkify library. Other clients and channel adapters were not checked. The rules in §4.C are prevention for future renderers and for those surfaces.

**Verification tasks before the bridge resumes.** Both facts are [UNVERIFIED] upstream. The design keeps the requester-only rules either way; each task must be done, and its result recorded on dewee#3419, before the bridge comes off hold.
1. **Mention routing for non-user messages.** Verify whether Gateway mention, keyword or trigger routing applies to message kinds that do not come from a user. §4.C excludes `app_output` from all of them regardless; the result says whether the risk is live today and which routing paths the exclusion must cover.
2. **Visibility of tool-call events.** Verify whether every room member sees the run-stream `tool.call` and `tool.result` events. The design sends `app_tool.call`, `app_tool.consent_requested`, `app_context.consent_requested` and their arguments and results only to the requester's stream, with a non-sensitive status for others; B8's checks do not depend on the answer. If the existing projection is room-wide, dewee#3419 must add the requester-only filter.

**Owner questions.** The three questions raised in the security revision (media posts under the DM skip, the reach of shared-room consent, and the first media slice) have provisional coordinator answers in §12, each pending owner confirmation.

## 12. Decisions

**Coordinator decisions (2026-12-02)**, answering the six original open questions on #151 under the owner's delegation:

1. **App media** goes through the attachment contract of dewee#3234, which sniffs the bytes and strips metadata, not through the existing media route. Text, tool calls and `app_output` do not wait for it.
2. **The host accepts only `ArrayBuffer`**, so it can size and check the bytes immediately. Apps convert a Blob before they send it.
3. **An app post never starts an agent run on its own.** A run starts only when the person picks "Post and ask".
4. **Personal DMs.** The person may skip the post confirmation for the current panel session only. The choice is reset when the panel closes and is never stored. Shared rooms always confirm.
5. **App-registered tools** (draft in MCP Apps) ship behind their own default-off flag. In shared rooms they are delivered only to the panel of the member whose turn started the run, the same rule as other app tool calls.
6. **`blob:` in the frame's image and media policy** is proposed, scoped to the view frame only. Security QA must approve it before it ships, together with the size, rate and image-dimension limits, whose final values come from staging measurements. Security QA found it acceptable under the conditions in §8.1.

Security QA of the protocol design runs before any bridge capability id leaves `dark`.

**Owner decision on shared rooms (2026-12-02), verbatim:** "Room chung: chọn (a) bắt người yêu cầu đồng ý trước mỗi lần agent đọc dữ liệu từ app". In a shared room, the requester consents before each agent-driven read of app data. The Gateway enforces it at dispatch; the consent is bound to the verified requester, app, tool and an argument digest, and is single-use; the prompt is host chrome shown only to the requester; denial or timeout returns a typed refusal to the agent. It is recorded on #151 and dewee#3419, and designed in §4.B.

**Coordinator provisional answers (2026-12-02).** Each is **provisional, pending owner confirmation**; none is an owner decision yet.
1. **Media posts.** Every post that carries media keeps the preview, including in a personal DM. The panel-session DM skip covers text-only posts. *Provisional, pending owner confirmation.*
2. **Shared-room consent reach.** The consent applies to app-pushed model context (§4.C) and to agent-driven writes (§4.B), not only to agent reads. *Beyond the owner's wording, pending confirmation.*
3. **First media slice.** It is images-only. Audio and video wait for Gateway metadata stripping, and PDF waits for verified scanning (§4.E). *Provisional, pending owner confirmation.*

## 13. Security QA resolutions

Each blocker names where it is enforced, the check, and when it is rechecked.

**B1. Tool poisoning and version-pinned approval.** *Resolution:* enforced on the **server** at dispatch, with the client as a second filter. The Gateway lists to the agent only the reviewed manifest's fields at the instance's `version_digest`; the host turns the frame's `tools/list` into presence bits and discards its text. The approval key is `(package, version_digest, tool, class, schema digest)`, and dispatch requires the instance digest to equal the approved digest. Rechecked at dispatch, ack and result (digest), and at register (an update tears down old instances). See §4.B.

**B2. Shared-room disclosure.** *Resolution:* enforced on the **server** at dispatch, per the owner's decision. In a shared room the Gateway emits no `app_tool.call` until the verified requester has given a single-use consent bound to requester, install, digest, tool, argument digest and `call_id`; the prompt is host chrome on the requester's private stream; denial and timeout return `consent_declined` and `consent_timeout`. The Gateway checks for a current instance first, so `app_not_open` never shows a prompt. Rechecked at dispatch (consent consumed, room type decided by the Gateway), and at ack and result (membership, instance current, room type re-evaluated: a room that became shared without consent withholds the result with `consent_required`). App context consumed by a shared-room run needs its own context consent, enforced when the run consumes it (provisional answer 2, §12, beyond the owner's wording, pending confirmation). See §4.B and §4.C.

**B3. Confused deputy through the app.** *Resolution:* enforced on the **server** at the app tool call. Calls made while an agent → app call is in flight carry its `call_id` and are checked against requester ∩ agent delegation ∩ manifest ∩ approval, plus the catalog's agent-driven mark (default no), and audited as `agent_via_app`. Calls whose arguments leave the workspace are sensitive and need a trusted confirmation that shows the arguments; this, with catalog review, bounds a malicious app that waits out the causal window. Rechecked at the call and at approval resume. See §4.D.

**B4. Confirmation and approval integrity.** *Resolution:* enforced on the **server** at post and at resume. The Gateway mints `confirmation_id` and `interaction_id`, single-use, short-lived and bound to principal, instance, room, tool or post and a content or argument digest. Resume runs the stored request. The DM skip covers only a plain text Post, and the Gateway refuses `dm_session_skip` unless the room is still a personal DM when the post is stored. Rechecked at post, at publish after an asynchronous scan, and at resume. See §4.C and §4.D; media posts always preview (provisional answer 1, §12, pending owner confirmation).

**B5. Inert `app_output`.** *Resolution:* enforced on the **server** at post and at fan-out, and on the **client** at render. The Gateway excludes the kind from mention, keyword and trigger parsing, extra notifications, automations and channel mirroring; it accepts only plain text or restricted Markdown and `dewee-media:` attachments, and refuses every other URI scheme; nothing is unfurled. The host refuses the same schemes before posting and renders plain text. Rechecked at post and at publish. See §4.C.

**B6. Inline base64 bypass.** *Resolution:* enforced on the **client** at the bridge and on the **server** at the routes. The host routes every inline `image` or `audio` block through the `media/put` pipeline and ignores the declared type; the Gateway refuses inline binary on `/app-messages` (proposal), on app tool results and in model context. Refused outright while the media flag is off. Rechecked at upload and at post. See §2 and §4.E.

**B7. Chat media to the app.** *Resolution:* enforced on the **server** at every media read. The app read route requires a Gateway-minted grant `(instance_id, attachment_id, principal, expiry)` that exists only after the trusted picker or a per-file trusted approval, and the attachment must be in the instance's room. Agent-supplied attachment ids are never resolved without that approval. Rechecked at every media read; audited as `app.media_read` with its grant source. See §4.E.

**B8. Authority at ack, result and replay.** *Resolution:* enforced on the **server** at ack and result, and on the **client** at delivery. The Gateway checks the caller is the requester, the instance is the dispatched and current one, the state moves by CAS within the deadline, and membership, binding, flag and digest still hold; idempotency keys are scoped to `(principal, route, key)` with a body hash. The host delivers only after its own ack succeeds, only to its live instance, never from history or replay. A reconcile read resolves `outcome_unknown`. Rechecked at ack, result, resume and reconcile. See §4.B and §6.

**SHOULD findings**
- **S1 (Transferable DoS):** addressed. `proxy.html` gets a screen before relay, and the host keeps its own (§2); the 200 MiB test watches host heap (§9).
- **S2 (prompt fatigue, timing, spoofing):** addressed in "Bridge hygiene" (§4).
- **S3 (instance and lease):** addressed. Registration happens whenever any bridge flag is on; supersession and expiry are full teardowns; `instance_superseded` (§3).
- **S4 (model context):** addressed. Untrusted wrapping, a visible chip, text only, rechecks at consumption, and a span (§4.C, §6, §7).
- **S5 (media formats):** addressed. PDF off until scanning is verified and download-only; text and CSV served as plain downloads; audio and video refused until metadata stripping exists; file names cleaned; upload only on Post; recheck at publish; older chat attachments that skipped the dewee#3234 pipeline are refused to apps until reprocessed (§4.E). CSV formula escaping is not needed while CSV is download-only.
- **S6 (host preview decode):** addressed. Header parse before decode, and off-main-thread or sandboxed preview (§4.E).
- **S7 (teardown races):** addressed. Bridge generation, teardown-reply-only, ack after `initialized`, outcome surfaced later, Gateway refuses resume for a gone instance (§3, §4.B).
- **S8 (audit gaps):** addressed. Instance, consent, context, media read, pick and capture spans; confirmation mode; `agent_via_app`; argument HMAC; client violation counts at teardown (§7).
- **S9 (flags):** addressed. Parent chain, precedence, the full recheck list and the revocation-latency bound (§8).
- **S10 (requester propagation):** addressed. Synchronous child delegations inherit; async, scheduled and resumed runs are `requester_unverified`; steering by another member is covered by the shared-room consent (§4.B).
- **S11 (tool identity):** addressed. `app.<install-slug>.<tool>` namespacing, and flow D resolves `(server id, tool name)` from the manifest (§4.B, §4.D).

**NIT findings**
- **N1 (nonce leaves the client):** addressed. The session value never leaves the client; servers bind with `instance_id` (§3).
- **N2 (teardown id):** addressed. Teardown uses a host-issued id from the correlation table (§2).
- **N3 (errors to the frame):** addressed. Typed codes only; the permission-probing side channel is documented (§2).
- **N4 ("Open {app}" chip):** addressed. Rendered only from the typed event, only for a bound install, and not imitable by agent Markdown (§4.B).
- **N5 (egress methods):** addressed. `ui/open-link`, `ui/download-file` and `ui/request-display-mode` answer `-32601` until #7 defines them with a full-URL confirmation (§2).
- **N6 (same-site sandbox origin):** recorded for #93 and #134, which own the origin (§10). It is deferred from this note because no production origin exists yet.

**The review's open questions.** Q1 (mention routing for non-user messages, and rendering) and Q2 (visibility of tool-call events to every member) are verification tasks in §11 that must be done before the bridge resumes; the design keeps the requester-only rules either way. Q3 (shared rooms) is answered by the owner's decision in §12.
