# Mini-app ↔ host bridge: agent control, chat output, tools and media

Date: 2026-12-02 (Asia/Saigon). Design only; nothing is implemented. On hold: the owner is reviewing the broader mini-app direction, so the bridge is not yet recorded in DECISIONS.md D23 or the keep-all waves. Client issue #151, Gateway issue dewee#3419. A wave after #134. Builds on the #93 nonce bridge (`packages/app-core/src/features/apps/panel/bridge.ts` on `feat/apps-content-origin`, #133) and `contracts/app-view/`.

**Owner (verbatim).** "Mini-app và Tauri app nên có thể giao tiếp được với nhau, vd như cho phép dewee agent điều khiển mini-app, hoặc mini-app trả ngược kết quả phản hồi vào phần chat của Tauri app,..." and "Giao tiếp của Mini-app và Tauri app cần hỗ trợ cả multi-media nữa".

**Fixed by the coordinator.** JSON-RPC over the #93 postMessage bridge, aligned with MCP Apps; no Tauri IPC (the #134 invariant and escape test stay). The host (React app-core) is the only broker; every native or Gateway call is host-side. Media flows both ways as MCP content blocks; the frame keeps `connect-src 'none'` and never captures camera or microphone.

## 1. Spec baseline (checked 2026-12-02 against `ext-apps` raw `apps.mdx`)

| Item | Status |
| --- | --- |
| Stable `2026-01-26`: `ui/initialize`, `ui/message`, `ui/update-model-context`, `ui/open-link`, `ui/request-display-mode`, `tools/call`, `resources/read`, `ping`; notifications `initialized`, `size-changed`; host→view `ui/resource-teardown`, `ui/notifications/tool-input`, `tool-input-partial`, `tool-result`, `tool-cancelled`, `host-context-changed` | Verified |
| `_meta.ui.visibility` `["model","app"]`: host MUST reject app `tools/call` for tools without `"app"`, and MUST NOT list tools without `"model"` to the agent | Verified (stable) |
| `appCapabilities.tools {listChanged}` | Declared in stable, but no host→view method is defined there |
| Host→view `tools/list` and `tools/call` (app-registered tools), `notifications/tools/list_changed`, `ui/download-file`, `ui/notifications/request-teardown`; "registrations not persisted across sessions" | **Draft only.** Our use is a proposal behind its own flag |
| `ui/message` params `{role: "user", content: {type: "text", text}}`, a single text block; host "SHOULD keep the role" | Verified. **We deviate**: the role is ignored (see §4) |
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
| H→V | `tools/list` (draft) | → `{tools}`; host keeps only names in the reviewed manifest | ≤ 50 tools | extra tools dropped and reported |
| V→H | `ui/message` | stable `{role, content: {type: "text", text}}` accepted; `content` as a `ContentBlock[]` is the Dewee extension; `role` ignored | text ≤ 8 KiB, ≤ 4 media blocks; 6/min per instance | `denied`, `approval_declined`, `rate_limited`, `too_large` |
| V→H | `ui/update-model-context` | `{content?, structuredContent?}` | ≤ 16 KiB; coalesced to 1/s; last write wins | `too_large` |
| V→H | `tools/call` | `{name, arguments}` | args ≤ 64 KiB; 30/min, 4 in flight | `not_declared`, `denied`, `approval_required`→pending, `approval_declined`, `outcome_unknown` |
| V→H | `x-dewee/media/put` (proposal) | `{mimeType, name?, bytes: ArrayBuffer}` → `{uri: "dewee-media:<handle>"}` | ≤ 10 MiB per file; 50 MiB and 20 files per session | `unsupported_media`, `too_large`, `quota` |
| V→H | `x-dewee/media/pick` (proposal) | `{accept: mime[], multiple?}` → `{items: [{uri, mimeType, name, size}]}` after a trusted picker | 1 picker open at a time | `cancelled` |
| V→H | `x-dewee/media/get` (proposal) | `{uri}` → `{mimeType, bytes: ArrayBuffer}` | handle-bound, single use | `not_found`, `expired` |
| V→H | `x-dewee/media/capture` (proposal) | `{kind: photo\|audio\|video, maxSeconds ≤ 120}` → `{uri}` after trusted capture UI | 1 at a time | `cancelled`, `denied` |
| H→V | `ui/resource-teardown` | `{reason}` | host waits ≤ 2 s, then removes | n/a |

Content blocks follow MCP: `text`, `image` and `audio` (`data` base64, inline only up to 32 KiB decoded, so the message fits the 64,000 budget screened before the method is known), `resource` and `resource_link`. Larger media travels as `resource_link` with a `dewee-media:` handle. Error codes travel in JSON-RPC `-32000` `error.data.code`; unknown methods keep `-32601`.

**Required changes to existing contracts** (owners named):
- `screenMessage` (#133) rejects a `Blob` as malformed and counts `ArrayBuffer` bytes against the 64,000 budget. Add a separate media budget for the `x-dewee/media/*` methods only. Accept `ArrayBuffer` only; an app converts a Blob with `blob.arrayBuffer()`, so the host sizes and sniffs synchronously. (#93 lane)
- The bridge returns early on any message without `method`, so view replies are dropped today. Flow B needs reply correlation: host-issued ids, each answered once; unknown, duplicate and late ids are refused and tested. `proxy.html` needs no change: structured clone copies an `ArrayBuffer` (a transfer list is only an optimisation). (#93 lane; #134 embeds the same bytes)
- The view policy is `img-src data:; media-src data:`, so a view cannot show a received file through a `blob:` URL. Proposal: add `blob:` to `img-src` and `media-src` in `vectors.json` (no network reach). Needs Security QA. (#93 and #134)
- `hostCapabilities` stays `{}` until a capability is live; each one is advertised only when its flag is on.

## 3. Session lifecycle

1. **Mount.** The panel opens for one install in one room or session. The host checks the client id and the server flag, then registers an **instance** with the Gateway (`POST …/apps/{install_id}/instances {room}` → `{instance_id, lease_s}`, proposal). Without the agent-tools flag, nothing is registered.
2. **Ready and nonce.** As in #133: the proxy is ready, the host mints a 32-byte session and sends the view; it then waits for `ui/initialize` and `initialized`. Nothing is sent before `initialized` (spec MUST).
3. **Live.** The host renews the instance lease while the panel is visible and the bridge is live. Every request is bound to (workspace, room, install, instance, bridge session).
4. **Teardown.** Closing the panel, switching room or workspace, sign-out, unload, revoke, a flag turning off, or the view navigating:
   - send `ui/resource-teardown`;
   - abort owned in-flight work: H→V calls end as `cancelled`, or as `outcome_unknown` for `write`-class calls already delivered;
   - revoke the session's media handles and drop draft tool registrations;
   - delete the instance, then dispose the bridge. The Gateway also expires the lease.
5. **Reopen.** A new proxy document gets a new nonce and a new instance id. Nothing resumes: old handles, registrations and pending calls are gone, and authority is checked again.

## 4. Flows

**A. Agent → server tool with a UI (stable; owned by G5a #7 and dewee#3232, not by #151).** The Gateway runs the MCP server tool. The run stream's `tool.call` and `tool.result` events (`packages/core/src/protocol.ts:96-97`) carry the UI resource reference. The host forwards `tool-input` and `tool-result` to the instance opened for that call. #7 also owns the generic host methods (`tools/call` to the view's own server, `resources/read`). #151 adds B–E on top.

**B. Agent → app-registered tool (draft; new upstream semantics).**
- **Visible tools.** The agent sees an app tool only when the installed package's **reviewed manifest** declares it, the admin approved it in catalog review, the install is bound to the room, and the flag is on. The frame's runtime `tools/list` can only narrow this set.
- **Delivery.** It follows dewee's existing connected-browser relay pattern (details on dewee#3419). The Gateway emits a typed `app_tool.call {call_id, run_id, install_id, instance_id, tool, class: read|write, arguments, deadline}` (proposal) on the stream of the **one** instance registered by the run's verified requester for that room.
  - The newest registration wins (multi-tab, multi-device).
  - It is sent once and never re-sent.
  - The client must ack within 5 s, or the call fails as `app_unresponsive` (not executed). After the ack, a lost result is `outcome_unknown` for `write` and `timeout` for `read`.
  - The result returns by `POST …/app-tool-calls/{call_id}/result` with an `Idempotency-Key`.
- **Requester binding.** The target is the instance of the member whose own credential-verified turn started the run; in a shared room that is the member who asked, and no other member's panel ever receives the call. Runs with no credential-verified requester are refused (`requester_unverified`): system, background, scheduled, and channel runs whose user comes from a contact link.
- **No panel open.** The call returns at once with a typed refusal `app_not_open` (nothing waits). The requester's clients get `app_tool.open_requested` and show a trusted "Open {app}" chip in the run. That is the pending state; clicking it is the consent. The agent may call again on a later turn. The app is never opened automatically.
- **Untrusted result.** The app's result reaches the agent as untrusted tool output, the same boundary as C.

**C. App → chat.**
- **`ui/message`.** The host shows a trusted native preview, "{App} wants to post", with Post, "Post and ask {agent}" and Discard. Shared rooms always confirm; a personal DM with an agent may allow "don't ask again for this panel" (open question 2).
- **Posting.** It posts through `POST …/app-messages` (proposal) as the typed kind `app_output`, attributed `{install_id, package, version digest, posted_by: user}`. It is never `user` or `system`. The agent context wraps it as quoted, untrusted app data. A post starts no run; "Post and ask" is the user's own turn, with the output attached as data.
- **`ui/update-model-context`.** It goes only to the requester's private context for this room, never into room history. Last write wins. It is dropped at teardown.

**D. App → tools.** The host forwards to `POST …/apps/{install_id}/tool-calls` (proposal) with an `Idempotency-Key`. The Gateway enforces the intersection in §6. A `write` or sensitive call returns `approval_required` with an interaction id; the host shows trusted native confirmation, then resumes. The frame never sees a token, a URL or an approval control.

**E. Media.**
- **App → chat.** `media/put` puts bytes in the host's session store, where the host sniffs the MIME (not the declared type) against an allowlist: PNG, JPEG, WebP, GIF, MP3, M4A/AAC, Ogg/Opus, WAV, MP4, WebM, PDF, plain text, CSV. SVG and HTML are not on it. On Post, the host uploads through the relay. The **Gateway re-sniffs**, strips EXIF and other metadata, checks size, quota and scan, and returns an attachment id that the `app_output` message references.
- **Chat → app.** Only from `media/pick` (the user chooses in a trusted picker) or a `tool-input` the user approved. The host reads the attachment through the authorized route and hands bytes to the view. There is no silent read of room media.
- **Capture.** Capture in the frame is impossible: deny-all `permissions-policy`, no `allow-*` beyond scripts. `media/capture` runs host-side native or browser capture after consent, then returns a handle.
- **Handles.** `dewee-media:<128-bit random>` is bound to (workspace, room, install, instance, bridge session, direction) and expires at teardown or after 10 minutes. `get` is single-use; a handle is never a URL.

## 5. Threat model

| Threat | Mitigation |
| --- | --- |
| Malicious app | Opaque origin, `connect-src 'none'`, no IPC (#134 proof); method allowlist; manifest-bounded tools; Gateway-side enforcement; per-instance rate and size caps |
| Malicious agent output (a prompt asks to drive an app into a write) | App tool `write` class goes through the Gateway's approval policy; arguments are schema-validated; results go to the view as data only |
| Confused deputy (the app borrows the user's or the agent's power) | App-initiated calls run as the **user ∩ manifest ∩ admin approval ∩ room binding**, never the agent's delegation; agent-initiated app calls run as the requester ∩ agent delegation; each side is labelled in the audit |
| Replay | Per-document nonce; per-instance ids; call ids single-use; `Idempotency-Key` on every write; `outcome_unknown` never re-sent |
| Prompt injection through app output | `app_output` kind is never an instruction; quoted with provenance in the agent context; no auto-run; `ui/message` role ignored |
| Cross-room or cross-workspace leakage | Instance, handles and context bound to workspace and room; the room binding is rechecked per call; context and handles are dropped on switch; a call to another member's instance is impossible by construction |
| Denial of service | 60 msg/s; per-method caps; media byte budgets; bounded in-flight calls; deadlines; lease expiry; Gateway per-user and per-install rate limits |
| Polyglot file (e.g. JPEG+ZIP, HTML in PNG) | Sniff the bytes, then re-encode images on the Gateway; serve with `nosniff` and a fixed content type; no SVG or HTML |
| Decompression bomb | Check declared dimensions and duration before decode; pixel cap (e.g. 40 MP); stop decoding at the cap; byte caps are checked before parse |
| Oversized Transferable | Host checks `byteLength` before copy or sniff; per-session budget; refusal with no partial store |
| Handle replay or reuse across rooms | Binding tuple checked on every use; single-use `get`; revoked at teardown and room switch |
| Metadata leak (EXIF GPS, author, device) | Gateway strips metadata on store (authoritative); the host strips before preview (UX); a test asserts no GPS tag survives |

## 6. Authority intersection at each side effect

| Side effect | Rechecked at (Gateway unless noted) |
| --- | --- |
| Agent → app call dispatch and result | Flag; verified requester; agent delegation; install active and bound to the room; tool in the reviewed manifest; instance owned by the requester and leased; `write` → approval policy |
| App → server tool | Flag; the user's own permission for the underlying tool or connector; manifest ∩ admin approval ∩ visibility includes `app`; room binding; approval for `write` or sensitive, rechecked again at resume |
| App message post | Flag; membership of the room now; install bound; confirmation recorded; attachment ids owned by the poster and the same room |
| Media upload and read | Flag; quota; sniffed MIME; scan state (dewee#3234); resource ACL at every read (dewee#3114 gate) |
| Panel open and instance register | Client id and server flag (client visibility only); the Gateway lease checks membership and binding |

## 7. Audit and trace

- **Gateway spans** (bounded keys only):
  - spans: `app_tool.dispatch`, `app_tool.result`, `app.tool_call`, `app.message_post`, `app.media_upload`;
  - keys: `install_id`, package version digest, tool, class, instance id, requester, initiator (`agent` or `app`), approval id, outcome, error code, bytes, sniffed MIME.
- **Never recorded:** arguments, message text, media bytes or file names.
- **Causal chain:** run → tool attempt → dispatch → ack → result or outcome, plus approval and media children. Refusals, timeouts, `outcome_unknown`, rate limits and teardown cancellations are recorded too.
- **Parity:** the same records in RGD, CCP and `dewee traces`.
- **Client:** the bridge's `onViolation` stays local and counted in development builds; product evidence is the Gateway audit.

## 8. Capability ids and flags (proposals)

| Client id (added by the #111 lane) | Server child of `first_party_clients` | Covers |
| --- | --- | --- |
| none: flow A uses #7's Apps host id | dewee#3232 | Flow A |
| `apps-bridge-agent-tools` | `app_bridge_agent_tools` (dewee#3419) | Flow B (draft spec) |
| `apps-bridge-messages` | `app_bridge_messages` | Flow C |
| `apps-bridge-tool-calls` | `app_bridge_tool_calls` | Flow D |
| `apps-bridge-media` | `app_bridge_media` (also needs dewee#3234) | Flow E |

All are default-off, and the kill switch wins. Each is checked at mount and at every dispatch, including on existing panels: a flag turning off tears down the matching methods (they then answer `-32601`).

## 9. Test plan

- **Unit (app-core).**
  - Method allowlist per enabled id.
  - Schema and size refusals.
  - `role` ignored.
  - Manifest-subset filter on `tools/list`.
  - Handle binding tuple; single-use `get`.
  - ArrayBuffer budget; Blob refused.
  - Sniff allowlist with polyglot fixtures.
  - Teardown cancels in-flight calls.
- **Integration (both host adapters, Gateway fakes clearly marked).**
  - Flag off; denied; `approval_required` → confirm → resume; declined.
  - Revoke mid-call; panel closed mid-call (`outcome_unknown` for `write`, no re-send).
  - Reopen (new nonce, nothing resumes); room and workspace switch.
  - Two tabs (newest wins); a shared-room member who is not the requester.
- **Escape-style (web real browsers per #93; desktop WebView2 harness per #134).**
  - The #134 probes re-run with the bridge live: no `invoke`, no `open_external`, no network.
  - Forged and stale session.
  - A message from a replacement document.
  - An undeclared tool; `tools/list` outside the manifest.
  - `ui/message` claiming `role: "system"`.
  - Flood beyond limits.
  - A 200 MiB ArrayBuffer and a Blob.
  - `getUserMedia` and `fetch` inside the view.
  - Handle reuse after a room switch.
  - A PNG decompression bomb; a JPEG with GPS EXIF.
- **End to end (staging, both hosts).**
  - The agent fills an app form and gets a result.
  - The app posts a chart image into a room, attributed, after confirmation.
  - The app calls a declared read tool, and a write tool that needs confirmation.
  - The user picks a chat image into the app.
- **Security QA scope.** All of §5, the `blob:` CSP change, the media extension methods, and the `ui/message` role deviation, signed off before any id leaves `dark`.

## 10. Ownership and order

- **Wave after #134.** It depends on #93 (#133) for the bridge, #7 for flow A and #121 for installs and bindings. No design-matrix row covers the bridge; it is a new owner request next to rows X12 (AGENT TOOL contribution), C44, X08, X13 and X27.
- **Server dependencies:**
  - dewee#3232 for flow A;
  - dewee#3419 for B–E;
  - dewee#3233 for manifest tool scope and review;
  - dewee#3234 for the media slice only.
- **Client files:**
  - the Apps lane owns `features/apps/panel/bridge*.ts` after #93 releases `panel/*`;
  - the relay integrator adds the `ClientMethod` entries and the desktop commands;
  - `contracts/app-view/` changes go through the #93 lane.

## 11. Assumptions and open questions

**Assumptions**
- Native rooms (dewee#3230) are not live yet. Until then, "room" means the existing chat session, and `app_output` must exist in both.
- The relay has no media route today; only auth, me, workspaces, agents, sessions and chat routes were found on dewee `dev` 1bf25fb7f.
- The existing chat media route does not meet the media rules above today; the gap and the reusable Gateway pieces are recorded on dewee#3419. Malware scanning on any media path is [UNVERIFIED].

**Open questions** (1 and 2 depart from the coordinator's wording and need confirmation)
1. Media goes through dewee#3234's attachment contract, not the existing chat media route, because that route does not sniff or strip metadata (see dewee#3419). The text and tool slices do not wait for it.
2. The host accepts `ArrayBuffer` only, not Blob, so it can size and sniff synchronously; app SDKs convert with `blob.arrayBuffer()`.
3. Does an app post ever start an agent run by itself? Proposed: no; only "Post and ask".
4. Personal DM: may the user skip confirmation per panel session? Shared rooms always confirm.
5. Ship draft app-registered tools (flow B) as experimental, or wait for the spec to stabilise? In shared rooms, is delivery to the asking member's panel acceptable?
6. Approve `blob:` in the view's `img-src` and `media-src`? Final limits (sizes, rates, the 40 MP pixel cap) are set after measuring on staging.
## 12. Coordinator decisions (2026-12-02)

The coordinator answered the six open questions above on #151, under the owner's delegation:

1. **App media** goes through the attachment contract of dewee#3234, which sniffs the bytes and strips metadata, not through the existing media route. Text, tool calls and `app_output` do not wait for it.
2. **The host accepts only `ArrayBuffer`**, so it can size and check the bytes immediately. Apps convert a Blob before they send it.
3. **An app post never starts an agent run on its own.** A run starts only when the person picks "Post and ask".
4. **Personal DMs.** The person may skip the post confirmation for the current panel session only. The choice is reset when the panel closes and is never stored. Shared rooms always confirm.
5. **App-registered tools** (draft in MCP Apps) ship behind their own default-off flag. In shared rooms they are delivered only to the panel of the member whose turn started the run, the same rule as other app tool calls.
6. **`blob:` in the frame's image and media policy** is proposed, scoped to the view frame only. Security QA must approve it before it ships, together with the size, rate and image-dimension limits, whose final values come from staging measurements.

Security QA of the protocol design runs before any bridge capability id leaves `dark`.
