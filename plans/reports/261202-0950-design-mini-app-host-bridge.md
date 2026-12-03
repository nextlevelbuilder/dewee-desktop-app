# Mini-app ↔ host bridge: agent control, chat output, tools and media

> **ON HOLD.** The mini-app direction is decided (docs/PRD.md "Mini-app direction", and the D23 amendment in DECISIONS.md, whose item 2 records the bridge's shared-room consents). Gate 5, the independent QA re-read of this note, **closed on 2026-12-02** with the approval of revision `b71cd7c`. The round-3 follow-ups (§13) land in this note. Gate 4, the lane-3 security QA, is closed for personal-DM beta (#165). The bridge stays on hold until gate 2 (#158) closes. This note is a design only: it is merged into dev as `29dd3d9` (#169), and no implementation issue opens from it while the bridge is on hold. Nothing here is implemented, and every upstream route, event, field and author-kind name is a **proposal**, not an existing contract.

Date: 2026-12-02 (Asia/Saigon). It was revised five times that day:
- after the first security QA of this design (8 BLOCKER, 11 SHOULD, 6 NIT; §13);
- after the owner's decision on shared rooms (§12);
- after the gate-5 re-read of revision `fdb3bc6` (3 BLOCKER, 7 SHOULD, 6 NIT; summary on the upstream Gateway contract; §13), together with the gate (a), (b) and (c) results recorded on the upstream Gateway contract and #158;
- after the gate-5 round-2 re-QA of `c4f0445` and `6fba0ed` (1 BLOCKER, 1 SHOULD, 10 NIT; §13);
- after the gate-5 round-3 re-QA, which approved `b71cd7c` with no blockers and closed gate 5 (0 BLOCKER, 2 SHOULD, 1 NIT; follow-ups in §13).

Client issue #151, Gateway contract: tracked upstream. Builds on the #93 nonce bridge (`packages/app-core/src/features/apps/panel/bridge.ts` on `feat/apps-content-origin`, #133) and `contracts/app-view/`. §13 maps every review finding to its resolution.

**Owner (verbatim).** "Mini-app và Tauri app nên có thể giao tiếp được với nhau, vd như cho phép dewee agent điều khiển mini-app, hoặc mini-app trả ngược kết quả phản hồi vào phần chat của Tauri app,..." and "Giao tiếp của Mini-app và Tauri app cần hỗ trợ cả multi-media nữa".

**Fixed by the coordinator.** JSON-RPC over the #93 postMessage bridge, aligned with MCP Apps; no Tauri IPC (the #134 invariant and escape test stay). The host (React app-core) is the only broker; every native or Gateway call is host-side. Media flows both ways as MCP content blocks. The frame never captures camera or microphone. **The frame is not offline:** its content policy blocks fetches, but other channels reach the network until #158 closes them (§1.1).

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

Binary media in `ui/message` and Transferables are not in either spec. They are Dewee extensions (proposal), negotiated as `hostCapabilities.experimental["dewee/media"]`. The stable `2026-01-26` `HostCapabilities` declares `experimental?: {}` with "structure TBD", and the ext-apps SDK types it as `Record<string, object>` (checked 2026-12-02). Because the structure is not fixed, a view that does not read the key simply sees no Dewee media methods, and the host never relies on the view having read it: every media method is still refused unless its flag is on.

**Out of scope.** Gate (a) on the upstream Gateway contract fixed lane 4 on the ext-apps `2026-01-26` `ui/*` names. This note therefore does not cover:
- A2UI's `McpApp` data-path messages, which are still "In progress" upstream;
- the PRD's lane-4 data-model wiring ("the bridge is the transport for this model").

Both wait for a stable spec and a separate design and review.

### 1.1 Egress model

**The fact (gate (b) on the upstream Gateway contract, and #158).** A view's content policy (`connect-src 'none'`, `frame-src 'none'` and the rest) blocks fetches, subresource loads and frames. It does not close the network. These channels still reach hosts the view chooses:
- WebRTC: STUN over UDP and TURN over TCP;
- `<link rel=preconnect>` and DNS prefetch;
- navigations that the policy blocks: the view navigating itself (`location.href`), a meta refresh and a nested `<iframe src>`. Each still opened a TCP connection, and a hostname target probably also leaks through a DNS lookup. In the #133 QA runs, `top.location` and `parent.location` made no connection (#158 correction); the spike still tests them;
- DNS lookups for hostname targets in general.

None of these can be blocked per origin or per frame in WebView2, and no engine control exists at all on web/PWA. A view that set `webrtc 'block'` in its policy still sent STUN in the #134 escape test.

**Rule for this design.** Until #158 closes these channels on the engine that renders the view, any data the bridge delivers into a frame is assumed exfiltratable by that app. Consents and grants decide what an app receives. They do not decide where the data goes next.

**Desktop target (#158, decided 2026-12-02 under the owner's delegation, reversible by the owner).**
- Lane-4 views render in a dedicated WebView2 environment with its own data folder.
- That environment is a **separate window by default**, because a separate window needs only stable Tauri APIs. A child webview is used only if the #158 spike shows it closes every channel and the `unstable` feature can be confined.
- The environment's traffic goes through a host-run egress proxy, set with `--proxy-server` in the WebView2 browser arguments (not Tauri's `proxy_url`), together with `--proxy-bypass-list=<-loopback>`, which is required. The proxy denies by default and allows only the origins the reviewed manifest declares, and the Gateway checks those origins.
- The environment runs with `--webrtc-ip-handling-policy=disable_non_proxied_udp` (not the `force-` form).
- The host window keeps its own environment, unchanged.
- This depends on #158 and its escape-test spike. The spike covers every channel above with loopback and non-loopback sinks and a DNS sink, and checks that the view and the bridge still work with the proxy on.
- **Spike result.** The #158 spike (#173) chose the separate-window shape. It corrected the WebView2 configuration, and the settings above follow that correction. The corrections and the open platform items are recorded on #158 (issuecomment-7336009530). No third-party lane-4 view renders until #173 passes independent QA and merges.
- WKWebView and WebKitGTK get bridge data only once an equivalent control passes the same checks there.
- **The broker in the separate-window layout is settled with the #158 spike.** This note assumes the host page parents the proxy frame and renders prompts next to it, but a separate window moves the view into a different WebView2 environment, where `postMessage` from the host window cannot reach it. The spike and #158 decide three things:
  - which page parents the proxy frame: a trusted host page in the lane-4 window that the app cannot script;
  - how the broker in the host window reaches that page: over a host-owned channel that the view frame cannot reach;
  - where trusted prompts render (item 3 below).

  The bridge protocol in §2, the checks in §6, and the invariant that the view frame has no IPC do not change with the layout.
- **Security sign-off the #158 spike must satisfy** (also proposed for #158's acceptance criteria). A separate window brings native IPC back into a window that holds untrusted frames: the channel between the windows is in practice a relay command called by the trusted page in the lane-4 window. The chosen layout ships only when all four hold:
  1. **One instance per window.** The host-window broker binds each lane-4 window to exactly one `(instance_id, bridge session)` by its window label.
     - A relay message is accepted only from the trusted parent page of the window bound to that instance, with the session check carried end to end.
     - A message from another lane-4 window, or another app's window, is refused, the same way today's source, origin and session checks refuse a stray message.
  2. **One command, unreachable from the frames.**
     - The relay command is the only command granted to the lane-4 window, scoped to that window's webview label. The host accepts a relay only from the trusted parent page.
     - No main-webview capability applies to that window's webview.
     - The #134 probes, re-run in the lane-4 window, show that neither the view frame (opaque origin) nor the proxy frame (sandbox origin) can invoke the relay command or any other command, including through injected init scripts.
  3. **Prompts only in the host window.** Trusted prompts render only in the host window, never in the lane-4 window, because the app owns that window's whole content area and an inert overlay does not carry across windows. A lane-4 window can sit on top of the host window, so a prompt's Confirm arms only once the prompt is visible and focused.
  4. **Independent review.** The chosen layout and its relay get an independent security review, with the escape-test evidence from items 1 to 3, before any bridge id leaves `dark` (§9 "Security QA scope").

**What the bridge may hand the frame.** "Data into the frame" means flow A's `tool-input` and `tool-result`, flow B arguments, flow D results, and flow E media (`media/get`, picked and granted chat media).

| What reaches the frame | Before #158 closes on that engine | Desktop WebView2, after #158 closes | Web/PWA (beta) |
| --- | --- | --- | --- |
| #133 baseline: handshake, host context (theme, locale, display), size, ping, teardown | Yes, only for the views allowed to render today (the gated first-party sample) | Yes | Reviewed packages only, and only when their rendering capability is on (#158 keeps `apps-isolated` and `apps-community` `dark` until it closes) |
| Data into the frame (flows A, B, D and E) | No: every bridge id stays `dark`, and #7 delivers no flow-A data to third-party or untrusted views | Yes, bounded by §4 and §6. Residual egress: the manifest-declared origins only | No |
| Flow C, out of the frame (`ui/message`, `ui/update-model-context`) | No: `dark` | Yes | No (see the alternatives below) |

After #158 closes, data handed to an app can still reach that app's declared origins. The catalog review checks declared egress (PRD, "Catalog, gallery and review"), and every consent prompt names those origins (§4.B).

**Web/PWA (decided 2026-12-02 under the owner's mini-app delegation, reversible by the owner).**
- In beta, lane-4 bridge data access is desktop-only.
- On web/PWA, untrusted lane-4 views (third-party `ui://` apps, §4.3) stay off.
- A reviewed package may render on web/PWA only with the #133 baseline and no bridge data, or not at all, until egress is closed there. The web host advertises none of the four bridge ids (§8). Whether it renders at all is decided by the Apps rendering capabilities and #158, not by this note.

Alternatives considered, any of which the owner can choose instead:
1. **Messages only on web.** Allow flow C on web/PWA for reviewed packages, because it carries data out of the frame, not into it.
2. **Accepted with a bounded policy.** Accept the open egress on web/PWA by an explicit owner decision under PRD gate 2: reviewed declared egress plus data minimisation.
3. **Lane 4 off on web.** No lane-4 view renders on web/PWA at all.

## 2. Message catalogue

V = view (app), H = host. Limits are proposals; the two marked † exist in the #133 bridge today (`maxMessageChars = 64_000`, `maxPerSecond = 60`).

| Dir | Method | Schema sketch | Limits | Errors |
| --- | --- | --- | --- | --- |
| V→H | `ui/initialize`, `ping`, `ui/notifications/initialized`, `…/size-changed` | as #133 | 64,000 chars †, 60 msg/s † | as #133 |
| H→V | `ui/notifications/tool-input` / `-partial` / `tool-result` / `tool-cancelled` | stable shapes; only for the tool call this instance was opened for (G5a, #7) | host→view, not screened; result ≤ 256 KiB | none (notification) |
| H→V | `tools/call` (draft) | `{name, arguments}` → `CallToolResult` (the view's reply) | args ≤ 64 KiB; reply ≤ 60,000 chars, more as a media handle; deadline 30 s, cap 120 s; 1 in flight per tool | `not_declared`, `timeout`, `cancelled` (teardown, or run stop and failure, §4.2) |
| H→V | `tools/list` (draft) | → `{tools}`; the host reads only which reviewed names are present. Descriptions and schemas from the frame are discarded (§4.B) | ≤ 50 tools | extra tools dropped and counted |
| V→H | `ui/message` | stable `{role, content: {type: "text", text}}` accepted; `content` as a `ContentBlock[]` is the Dewee extension; `role` ignored | text ≤ 8 KiB, ≤ 4 media blocks; 6/min per instance | `denied`, `approval_declined`, `rate_limited`, `too_large`, `busy` |
| V→H | `ui/update-model-context` | `{content?: text blocks only, structuredContent?}` | ≤ 16 KiB; coalesced to 1/s; last write wins | `too_large`, `unsupported_media` |
| V→H | `tools/call` | `{name, arguments}` | args ≤ 64 KiB; 30/min, 4 in flight | `not_declared`, `denied`, `approval_required`→pending, `approval_declined`, `busy`, `outcome_unknown` |
| V→H | `x-dewee/media/put` (proposal) | `{mimeType, name?, bytes: ArrayBuffer}` → `{uri: "dewee-media:<handle>"}` | ≤ 10 MiB per file; 50 MiB and 20 files per session | `unsupported_media`, `too_large`, `quota` |
| V→H | `x-dewee/media/pick` (proposal) | `{accept: mime[], multiple?}` → `{items: [{uri, mimeType, name, size}]}` after a trusted picker | 1 trusted prompt open per instance | `cancelled`, `busy` |
| V→H | `x-dewee/media/get` (proposal) | `{uri}` → `{mimeType, bytes: ArrayBuffer}` | handle-bound, single use | `not_found`, `expired` |
| V→H | `x-dewee/media/capture` (proposal) | `{kind: "photo"}` → `{uri}` after trusted capture UI. The first slice is images only, so `audio` and `video` are refused and no microphone or video capture exists | 1 trusted prompt open per instance | `cancelled`, `denied`, `busy`, `unsupported_media` |
| H→V | `ui/resource-teardown` | `{reason}`, with a host-issued correlation id | host waits ≤ 2 s, then removes | n/a |

**Content blocks** follow MCP: `text`, `image` and `audio`, `resource` and `resource_link`.
- Inline `image` blocks (`data` base64, at most 32 KiB decoded, so the message fits the 64,000 budget screened before the method is known) are never stored or forwarded as inline bytes. The host decodes each one and sends it through the same pipeline as `media/put` (§4.E); the declared `mimeType` is ignored everywhere. The resulting `app_output` stores text plus attachment ids only. Until the media flag is on, inline binary blocks are refused with `unsupported_media`.
- Inline `audio` blocks are refused at the bridge with `unsupported_media` in the first slice, which is images only (§12).
- `resource_link` and `resource` are accepted only when they name a `dewee-media:` handle minted for this instance. Every other URI scheme (`https:`, `ui:`, `file:`, `data:`, `blob:`) is refused by the host and again by the Gateway (§4.C).

**Errors returned to the frame** carry only the typed code in JSON-RPC `-32000` `error.data.code`; unknown methods keep `-32601`. The host never passes through Gateway message text, trace ids or internal detail. `denied` versus `approval_required` lets an app learn whether the user may call a declared tool; that is accepted and documented, because the set of tools is already bounded by the reviewed manifest.

**Not in the catalogue.** `ui/open-link`, `ui/download-file` and `ui/request-display-mode` answer `-32601`. They stay out until #7 defines them with a trusted confirmation that shows the full URL, as docs/MCP.md requires, because each one is host-mediated network egress that the egress proxy (§1.1) would not see.

**Required changes to existing contracts** (owners named):
- **Proxy screen (#93 lane).** `proxy.html` relays `{session, message}` with no size check, so a view can force two structured-clone copies of a huge payload before the host screens it. `proxy.html` therefore needs a screen: before relaying, it checks the total `ArrayBuffer` `byteLength`, string lengths and a rolling per-second byte budget, and drops and counts oversize messages. The host keeps its own screen as the second layer. #134 embeds the same bytes.
- **Host screen (#93 lane).** `screenMessage` (#133) rejects a `Blob` as malformed and counts `ArrayBuffer` bytes against the 64,000 budget. Add a separate media budget for the `x-dewee/media/*` methods only. Accept `ArrayBuffer` only; an app converts a Blob with `blob.arrayBuffer()`, so the host sizes and sniffs synchronously.
- **Reply correlation (#93 lane).** The bridge returns early on any message without `method`, so view replies are dropped today. Flow B needs host-issued ids from one correlation table, each answered once; unknown, duplicate and late ids are refused and tested. Teardown uses an id from the same table instead of the fixed `"teardown"`.
- **`blob:` in the view policy (#93 and #134).** The view policy is `img-src data:; media-src data:`. Adding `blob:` to `img-src` and `media-src` is acceptable under the six conditions in §8.1, and ships only with `apps-bridge-media`.
- `hostCapabilities` stays `{}` until a capability is live; each one is advertised only when its flag is on.

## 3. Session lifecycle

1. **Mount.** The panel opens for one install in one room or session. The host checks the client id and the server flag. When **any** bridge flag is on, it registers an **instance** with the Gateway (`POST …/apps/{install_id}/instances {room}` → `{instance_id, lease_s}`, proposal). The Gateway checks membership, the active install, the room binding and the flags at register. Flows B to E all bind to this `instance_id`; with every bridge flag off, nothing is registered and the bridge offers only the #133 methods.

   The Gateway also registers an instance only where the §1.1 isolation is live, and only for a reviewed package (proposal). Three conditions must all hold:
   - **A desktop session.** The session must be a desktop session, never a web/PWA one. AGENTS.md requires the desktop session to be a separate, audience-bound session, and relying on that audience here is a proposal.
   - **The isolation capability.** The client must report the isolation in its typed capability negotiation, as a client capability `apps-lane4-isolated` (proposal). The desktop client reports it only on an engine where #158's checks pass: WebView2 with the dedicated environment first, and not on WKWebView, WebKitGTK or a build without that environment.
   - **A reviewed-package install.** Registration requires the install to be a reviewed package. A third-party `ui://` app never registers an instance, so the Gateway refuses flows B to E for it, not only by their absence from §4.3.

   The Gateway cannot observe the engine, so this capability is the client's own report. It is bounded by the desktop audience, and it protects the user against an app, not against a user who modifies their own client. Before #158 closes, the bridge ids are `dark` and nothing registers on any host.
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

   A run that is stopped, fails or times out does not tear the panel down. It cancels that run's calls (§4.2).
6. **Reopen.** Nothing resumes: old handles, registrations and pending calls are gone, and authority is checked again. A `write` that was in flight at close still surfaces its outcome later in the run or the room through the reconcile read (§4.B), as "Outcome unknown, check before retrying".

## 4. Flows

**A. Agent → server tool with a UI (stable; owned by G5a #7 and the upstream Apps host issue, not by #151).** The Gateway runs the MCP server tool. The run stream's `tool.call` and `tool.result` events (`packages/core/src/protocol.ts` on this branch) carry the UI resource reference. The host forwards `tool-input` and `tool-result` to the instance opened for that call. #7 also owns the generic host methods (`tools/call` to the view's own server, `resources/read`). #151 adds B–E on top. Flow A hands data into the frame, so it follows the §1.1 table: no flow-A data reaches a third-party or untrusted view before #158 closes, and none reaches a view on web/PWA in beta.
- **This is a client rule.** #7 and the web host enforce it; no Gateway check backs it, which is acceptable under the §3 threat model (an app, not a modified client).
- **Proposed for #7's acceptance criteria:**
  - no `tool-input` or `tool-result` reaches a third-party or untrusted view before #158 closes;
  - none reaches any view on web/PWA in beta;
  - where feasible, the Gateway also refuses the `ui://` `resources/read` for web/PWA sessions.

**B. Agent → app-registered tool (draft; new upstream semantics).**
- **Tool definitions come from the review, not the frame.** The agent sees an app tool only when the reviewed manifest declares it at the instance's running `version_digest`, the admin approved it in catalog review, the install is bound to the room, and the flag is on. The agent sees the manifest's `name`, `description`, `inputSchema` and `class` only. The frame's runtime `tools/list` contributes a presence bit per reviewed name and nothing else; its descriptions and schemas are discarded, never merged.
- **Approval pinned to a version.** The approval record is keyed on `(package, version_digest, tool, class, schema digest)`. At dispatch the Gateway requires the instance's digest to equal the approved digest. A package update tears down live instances on the old digest, and new or changed tools stay invisible until they are re-approved.
- **Namespacing.** The agent sees app tools as `app_<install>__<tool>` (proposal), so an app cannot shadow a built-in tool or another install's tool.
  - This follows the Gateway's existing `mcp_<server>__<tool>` convention for MCP tools, with the `app_` prefix keeping app tools apart from MCP server tools.
  - Both parts are sanitised to `[a-zA-Z0-9_]`, the same set the Gateway uses for MCP server names. That avoids dots, which some providers' tool-name patterns may refuse. Each provider's pattern is not verified here; implementation checks it.
  - The whole name has a length budget of 64 characters (proposal), to be checked against each provider's limit at implementation. When sanitising or truncating makes two names collide, the Gateway appends a short digest of the install id.
  - The Gateway maps the name back to `(install_id, tool)` from its own table, never by parsing the string.
- **Requester binding.** The target is the instance of the member whose own credential-verified turn started the run. A synchronous child delegation inside the same turn inherits that requester. Async tasks, scheduled continuations, runs resumed after a restart, system and background runs, and channel runs whose user comes from a contact link are refused with `requester_unverified`.
  - **Group runs need a new upstream primitive.** A group run carries the group key as its user id, and today no credential-bound sender exists for it. A verified sender for group runs is therefore a dependency for shared rooms, listed on the upstream Gateway contract. Until it exists, a shared-room call fails closed with `requester_unverified`. That fence is accidental, so the shared-room switch below does not rely on it.
- **Room kinds.** The Gateway decides the room kind at dispatch, not the client.
  - A room is *personal* when all three hold:
    - its only human member is the requester;
    - the agent is the other party;
    - the agent, the room and the install all belong to the install's workspace.
  - A room is *external* when it has any participant or agent from another workspace (docs/FEDERATION.md: a DM is a restricted shared context, and an external agent executes in its own workspace). A cross-workspace DM is therefore never personal. Flows B to E are refused in external rooms with `external_room` until an explicit bilateral app policy exists.
  - Every other room is *shared*.
- **Shared rooms are behind their own switch.** Every shared-room path is refused with `shared_room_unavailable` unless the server child `app_bridge_shared_rooms` is on (§8). This covers dispatch, both consent mints and context use. The switch cannot be turned on until the upstream timeline and transcript read-scope fixes are in the running Gateway build, which the Gateway checks through their capability markers (§8). Enabling the bridge for personal rooms never enables shared rooms.
- **Shared rooms: consent before every agent-driven call (owner decision, final answer 2, §12).**
  - **The prompt.** In a shared room, before any `app_tool.call` is emitted, the Gateway emits `app_tool.consent_requested {call_id, tool, class, summary, egress_origins, expires_at}` (proposal), only to the requester (§4.1). The call is then in state `consent_pending`.
  - **What the host shows.** The prompt is trusted host chrome outside the frame, shown on each of the requester's connected clients. It shows:
    - the reviewed app name and icon, the tool and the class;
    - the summary;
    - the origins the reviewed manifest lets the app reach ("This app can send data to: …");
    - the line "The result can appear in this room's conversation."
  - **The summary is the Gateway's own.** The Gateway renders it from the canonical arguments against the reviewed `inputSchema`, bounded, with "Show all". It is never text the agent wrote. A `write` shows the full arguments.
  - **The consent.** The requester's Allow mints a consent through `POST …/app-tool-calls/{call_id}/consent` (proposal). The Gateway:
    - binds it to `(verified requester, install, version_digest, tool, SHA-256 of the canonical arguments, call_id)`;
    - makes it single-use;
    - expires it after 60 s (proposal).
  - **No standing consent.** There is no "allow for this session": every read asks again, and a `write` asks too, in the same prompt as its approval. A bridge "always allow" grant, if one exists at all, is Gateway-held and keyed on `(principal, install, version_digest, tool, schema digest)`. The reviewed approval has a different key, `(package, version_digest, tool, class, schema digest)`. Because the grant includes the version digest, a package update invalidates it. It can skip only the personal-room write approval. It never satisfies a shared-room consent, and it never skips the confirmation of a sensitive call (§4.D). A lane-3 per-control grant (keyed on the control's binding digest, #165) never applies to a lane-4 app tool.
  - **Refusals.** Denial returns `consent_declined` to the agent, and expiry returns `consent_timeout`. Both are typed refusals, and the app is never called.
  - **What other members see.** Only the non-sensitive status "Waiting for {requester}", then the agent's reply. They receive no app tool event, and no event carries the arguments, the summary or the raw result to them. Stored records follow §4.1, and that section is why shared rooms wait on the read scope of stored records.
- **Personal rooms.** Reads need no consent. Writes follow the approval policy, where the "always allow" grant applies.
- **Order of checks.** The Gateway first checks that the run is live (§4.2) and that the requester has a current instance. With no panel open the call ends as `app_not_open` (below) and no consent prompt is shown. Only then, in a shared room, does it ask for consent.
- **Room changes kind mid-call.** At ack and at result the Gateway re-evaluates the room kind. If a call dispatched without consent in a personal room finds the room shared, the result is not released into the run: the agent gets the typed refusal `consent_required`, and for a `write` the outcome is reported only to the requester. The agent may call again, which then asks for consent. A room that became external ends the call with `external_room` in the same way.
- **Call states (proposal).** `consent_pending` (shared rooms only) → `dispatched` → `acked` → `done`. The other states are:
  - `cancelled` (§4.2);
  - `outcome_unknown`, for a `write` after ack;
  - `timeout`, for a `read` after ack.

  Every transition is a Gateway CAS. A call in a terminal state accepts nothing more.
- **Delivery.** It follows dewee's existing connected-browser relay pattern (details on the upstream Gateway contract). After consent (shared room) or directly (personal room), the Gateway emits a typed `app_tool.call {call_id, run_id, install_id, instance_id, tool, class: read|write, arguments, deadline}` (proposal), addressed to the connection of the **one** current instance registered by the requester for that room (§4.1). The newest registration wins (multi-tab, multi-device).
  - It is sent once and never re-sent.
  - The client must ack within 5 s, or the call fails as `app_unresponsive` (not executed). The host acks only after the view is `initialized`, and posts the `tools/call` to the view only after its own ack succeeded and only when the event's `instance_id` equals its live instance. It never delivers from history, a reconnect replay, or another tab's event.
  - After the ack, a lost result is `outcome_unknown` for `write` and `timeout` for `read`.
  - The result returns by `POST …/app-tool-calls/{call_id}/result` (proposal) with an `Idempotency-Key`. A reconcile read, `GET …/app-tool-calls/{call_id}` (proposal) → state and outcome, lets the host and the agent check `outcome_unknown` before any retry.
- **No panel open.** The call returns at once with a typed refusal `app_not_open` (nothing waits). The requester's clients get `app_tool.open_requested`, emitted only for an install bound to that room and addressed only to the requester (§4.1), and show a trusted "Open {app}" chip in the run. The chip renders only from that typed event, styled so agent Markdown cannot imitate it. Clicking it is the consent to open; the agent may call again on a later turn. The app is never opened automatically.
- **Untrusted result.** The app's result reaches the agent as untrusted tool output, the same boundary as C. Inline binary blocks in the result are refused (§2).

**C. App → chat.**
- **`ui/message`.** The host shows a trusted native preview, "{App} wants to post", with Post, "Post and ask {agent}" and Discard. Shared rooms always confirm.
- **The personal-DM skip.** In a personal DM with an agent, the user may choose "don't ask again for this panel" (coordinator decision 4). It is reset when the panel closes.
  - It covers only a text-only Post.
  - It never covers "Post and ask", a post with any attachment, tool writes, capture or pick. Every post that carries media shows the preview, including in a personal DM (final answer 1, §12).
- **Posting.** It posts through `POST …/app-messages` (proposal) as the typed kind `app_output`, attributed `{install_id, package, version digest, posted_by: user}`. It is never `user` or `system`.
  - Each post carries either a Gateway-minted `confirmation_id` or the mode `dm_session_skip`. The `confirmation_id` is single-use, expires quickly, and is bound to `(principal, instance_id, room, SHA-256 of the canonical content and attachment ids)`.
  - The Gateway refuses `dm_session_skip` unless all three hold when the post is stored:
    - the room is still a personal DM between the poster and the agent;
    - the post has no attachment ids;
    - the post is not "Post and ask".
  - The client's choice of mode is never trusted on its own.
- **Inert output (tracked upstream).** `app_output` gets its own author kind, `app` (proposal), next to the existing agent, human and system kinds.
  - **Routing.** The Gateway enforces inertness at routing, not only at parsing. Team-room routing takes the sender kind and routes only human senders, as the upstream author-kind issue asks. An `app` post is never mention-parsed or mention-routed, and never starts a run or a room turn.
  - **Channels.** `app_output` is never mirrored to any channel adapter. A mirrored copy that a connector re-ingests from an account it does not recognise as the bot would come back as a person's post, so no labelled-mirroring exception exists in this design.
  - **Fan-out.** It is excluded from keyword and trigger parsing, from automations, and from notification fan-out beyond the normal new-message notice.
  - **Rendering.** Text renders as plain text, or as restricted Markdown with no images, no raw HTML and no autolinks. Nothing in `app_output` is unfurled.
  - **"Post and ask"** is the user's own turn, with the output attached as quoted, untrusted app data.
- **`ui/update-model-context`.** It goes only to the requester's private context for this room, never into room history.
  - It accepts text and `structuredContent` only, wrapped as quoted, untrusted app data with provenance, the same as `app_output`.
  - The requester sees an "App context attached" chip that opens the exact content the agent receives.
  - Stored app context belongs to the requester who owns the instance. Only runs started by that verified requester consume it, under the same propagation rules as flow B: a synchronous turn or its synchronous child delegation. Async, scheduled, resumed, system and channel-contact runs never receive app context, and neither does any other member's run.
  - When a run consumes the stored context, the Gateway rechecks the flag, instance liveness and install binding; context from a dead instance is never injected.
  - Last write wins, and the context is dropped at teardown.
- **App context in shared rooms (context consent, final answer 2, §12).** Stored app context is app data that a public reply can disclose, so in a shared room it is injected only with the requester's consent, to the same standard as flow B.
  - When a requester's run would consume stored context, the Gateway emits `app_context.consent_requested {run_id, install, bytes, expires_at}` (proposal), only to the requester (§4.1). The host shows it as trusted chrome with the app name and the "App context attached" content.
  - Allow mints a consent through `POST …/runs/{run_id}/app-context-consent` (proposal), bound to `(verified requester, install, version_digest, run_id, SHA-256 of the stored context)`, single-use, 60 s expiry.
  - Without it (declined, timed out, or the context changed after consent), the run proceeds **without** the app context, and the agent is told `app_context_withheld`. If the run stops while the prompt is open, the prompt is withdrawn and a later Allow is refused (§4.2).
  - The Gateway enforces this when the run consumes the context.

**D. App → tools.** The host forwards to `POST …/apps/{install_id}/tool-calls` (proposal) with an `Idempotency-Key`. The Gateway resolves `(server id, tool name)` from the manifest, never from a bare name supplied by the frame, and enforces the intersection in §6.
- **Agent-driven calls (causal binding, derived by the Gateway).** The Gateway decides whether a flow-D call is agent-driven from its own call table, not from anything the client sends.
  - On every flow-D call, it looks up the agent → app calls for that `instance_id` that are `dispatched` or `acked`, or that reached a terminal state other than `cancelled` less than 5 s earlier (proposal) by the Gateway's clock.
  - If one exists, the call is agent-driven whether or not the client sent a `call_id`. It is checked against **requester ∩ agent delegation ∩ manifest ∩ admin approval** and the catalog's "callable by the app while agent-driven" mark, whose default is no. It is audited with `initiator: agent_via_app` and the causal `call_id`.
  - A `call_id` the client sends is used only for correlation. A `call_id` that is not live for that instance is refused with `invalid_call`.
  - The window closes at once, with no grace period, when the call is cancelled. For the next 5 s every flow-D call from the instance is refused (§4.2).
- **Sensitive calls.** A call is sensitive when it is a `write`, or when its arguments leave the workspace: a remote or third-party connector, search or fetch.
  - A sensitive call returns `approval_required` with a Gateway-minted `interaction_id`. The id is single-use, expires quickly, and is bound to `(principal, instance_id, room, tool, SHA-256 of the canonical arguments)`.
  - The host shows trusted native confirmation with the arguments, then resumes. **Resume runs the stored request** and never accepts new arguments. The PRD's "always allow" grant never skips this confirmation.
  - This rule bounds egress through declared tools only. The frame's own network channels are bounded by §1.1, not by this rule.
- The frame never sees a token, a URL or an approval control.

**E. Media.**
- **App → chat.** `media/put` and inline blocks put bytes in the host's session store, where the host sniffs the MIME (not the declared type) against an allowlist, then parses dimensions, frame count and duration from the header before any decode. The **Gateway re-sniffs**, strips metadata, checks size, quota and scan, and returns an attachment id that the `app_output` message references. The upload happens only on Post; staged uploads that are never posted expire. If the scan is asynchronous, the Gateway rechecks membership, install binding and the flag when the post is published.
- **Allowlist.** The first media slice is images only (final answer 3, §12). Images: PNG, JPEG, WebP, GIF, re-encoded on the Gateway, which removes EXIF, XMP, PNG `tEXt`/`eXIf` and similar chunks. Audio and video (MP3, M4A/AAC, Ogg/Opus, WAV, MP4, WebM) are accepted only once the Gateway remuxes or strips their metadata (ID3, Vorbis comments, MP4 location atoms); until then they are refused. PDF stays off until scanning in the upstream attachment pipeline is verified, and is then served only as a download (`Content-Disposition: attachment`, `nosniff`, fixed type), never rendered in the host preview or inline in chat. Plain text and CSV are always served as `text/plain; charset=utf-8` or `text/csv` with `nosniff` and download disposition; CSV is download-only. SVG and HTML are not on the list.
- **File names.** App-supplied names have bidi and zero-width characters stripped and a length cap; the extension comes from the sniffed MIME.
- **Host preview.** The preview never decodes app bytes on the host's main thread. The host refuses anything above the pixel or frame cap from the header parse, and decodes previews in a worker (`createImageBitmap` with `resizeWidth`) or inside the sandbox origin.
- **Chat → app (grant-gated).** The Gateway mints an **app media grant** `(instance_id, attachment_id, principal, expiry)` only from the trusted picker's selection, or from a per-attachment trusted approval that names the file and the room. The app read route requires that grant, and the attachment must belong to the instance's room. Attachment references inside agent-supplied arguments are never resolved automatically; each one prompts per file. There is no silent read of room media. The grant-gated read serves only attachments that went through the upstream attachment pipeline (sniffed, metadata stripped). Older chat attachments stored through the existing media route are refused to apps (`unsupported_media`) until they are reprocessed, because that route does not sniff or strip (§11).
- **Capture.** Capture in the frame is impossible: deny-all `permissions-policy`, no `allow-*` beyond scripts. `media/capture` takes a photo only, using host-side native or browser capture after consent. It then returns a handle, and the photo goes through the same pipeline. Microphone and video capture are not offered.
- **Media handed to the app is data into the frame**, so it follows §1.1. `media/get` and granted chat media are desktop-only, and only after #158 closes.
- **Handles.** `dewee-media:<128-bit random>` is bound to (workspace, room, install, instance, direction) and expires at teardown or after 10 minutes. `get` is single-use; a handle is never a URL.

**Bridge hygiene (all flows).** At most one trusted prompt is pending per instance; later requests get `busy` and are not queued. After a decline or cancel, prompts back off exponentially, and after 3 declines they are suspended for the rest of the panel session. The Confirm button arms only after it has been visible for about 500 ms and the pointer has moved. Prompts render outside the frame, or as a modal over a frame made inert, and show the reviewed app name and icon.

### 4.1 Who sees app data

**Decided 2026-12-02 under the owner's mini-app delegation, reversible by the owner:** requester-only delivery is enforced by the bridge on the Gateway itself and does not wait for the upstream timeline read-scope issue, which remains a dependency for timeline reads only, and stored records are covered below.

**What gate (c) found** (the upstream Gateway contract and the upstream timeline read-scope issue; described here without upstream internals):
- tenant admins receive every agent event over WS, including other members' tool calls and results;
- an agent event with no user id is broadcast to every non-customer member of the tenant;
- group runs carry the group key as their user id, so in a shared room only the web-chat SSE tap delivers tool events to the requester;
- tool calls and results are stored as run-timeline items, and the read scope of the timeline is unconfirmed;
- channels can post tool names as progress.

**Definitions.**
- **App data** is any of these:
  - the arguments and results of agent → app calls (flow B) and of flow-D calls;
  - consent summaries;
  - app context content;
  - `app_output` content before it is posted;
  - media bytes and file names going to or from an app.
- **Metadata** is `run_id`, `call_id`, `install_id`, the tool name and class, the initiator, the outcome and error code, timestamps, byte counts, and the HMAC of the argument digest (§7).

**Rules (Gateway, proposal).**
1. **Strip at the source.** For an app tool, the Gateway builds the generic run events (`tool.call`, `tool.result`) and the run-timeline items from metadata only. One projection serves every consumer: the per-user filter, the admin bypass, the web-chat SSE tap, the MCP events server, and any client or channel. No filter downstream has to get it right.
   - Under today's routing, those events reach the requester's own clients and tenant admins, not other members' clients in a shared room, because group runs carry the group key.
   - The metadata, including the tool name, therefore reaches the requester and admins. Other members see only the room status.
   - Rule 3 keeps these events off the broadcast that a missing user id would trigger.
2. **App data travels only by requester-addressed delivery (proposal, depends on the upstream Gateway contract).**
   - Each app-data event carries a `recipient` field: the pair `(workspace, principal)` of the verified requester. The Gateway sets it in the call or consent record at dispatch, from the run's verified requester and the run's workspace (§4.B). It never uses the run's user id or the group key.
   - A connection receives the event only when both its authenticated workspace and its principal equal `recipient`. A device signed in to another workspace never shows this workspace's consent summary or write arguments.
   - `app_tool.call` and `app_tool.cancel` go further, to the one connection that registered the target instance.
   - **A dropped connection is not rebound silently.** If the connection that registered the instance drops, delivery to it fails closed: the ack deadline passes and the call ends `app_unresponsive`. Only an explicit re-attach rebinds delivery. The re-attach is an attach for that `instance_id` (proposal), made by the instance's owner from the same desktop session and workspace, and checked like a lease renewal. The newer attach replaces the older connection. Otherwise the panel registers a new instance. A call already dispatched is never re-sent to the new connection.
   - The event never enters the agent-event bus path, so the admin bypass and the broadcast for a missing user id never see it.
   - The desktop client receives it on the relay's authenticated event stream for its desktop session, not only through the web-chat SSE tap. This uses dewee's connected-browser relay pattern, the same one §4.B proposes for `app_tool.call`.
   - The run's user id and the routing of its other events are unchanged.
3. **Fail closed.** A missing or unverified `recipient` means the event is not delivered: the call ends `requester_unverified`, and nothing is broadcast. An app tool event is never emitted with an empty user id.
4. **The requester-addressed events** (all proposals) are `app_tool.call`, `app_tool.consent_requested`, `app_tool.consent_withdrawn`, `app_tool.cancel`, `app_tool.open_requested` and `app_context.consent_requested`. Consent prompts and "Open {app}" chips go to every connection of the requester, so the requester can answer on any device and §4.2 can dismiss them everywhere.
5. **Stored content.** Arguments, results and consent summaries are kept in the app-tool-call record. Only the requester, or the run's own agent, can read it, through the reconcile read (§6). Admins get no content access in this design; if one is ever added, it is a separate audited path.
6. **Channels.** Channel progress never names an app tool in a shared room. It shows only a generic "Using an app" status, or nothing. It never carries arguments in any room.
7. **Other members.** They see the room status "Waiting for {requester}" and then the agent's reply, which the requester's consent covers (§4.B).
8. **Scope of the rule.** The requester-only rule covers app tool events and stored app-tool records. It does not cover what the agent writes in its reply. A reply that quotes an app result is an ordinary chat message under the room's normal visibility; in a personal DM, that includes today's admin event bypass. In a shared room, the consent prompt warns the requester that the result can appear in the conversation.

**Stored records and their dependencies.** Event delivery (rules 1 to 4) waits on neither of the items below. Under rule 1, timeline items hold metadata only, but two stored records still matter:
- **Run timeline (tracked upstream).** The upstream timeline read-scope issue asks for the read scope of run timelines to be confirmed and limited. With metadata-only items this concerns metadata, plus any items stored before this design.
- **Run transcript (tracked upstream).** The app result enters the run as untrusted tool output, so the agent's run transcript holds it in full. The upstream transcript read-scope issue asks for every transcript read path to be scoped: app-tool content only for the requester, and metadata only for everyone else, including admins and derived summaries or indexes. The timeline read-scope issue does not cover transcripts.
- **Shared rooms wait on both, enforced by a switch.** Shared-room flow B and shared-room context injection run only when `app_bridge_shared_rooms` is on (§8). That switch has the upstream timeline read-scope fix and the upstream transcript read-scope fix as prerequisites, and cannot be enabled while either is missing from the running build. With it off, the Gateway refuses shared-room dispatch and both consent mints with `shared_room_unavailable`, and withholds shared-room context (§6).
- **Personal rooms.** The requester's own transcript follows the existing policy for that DM.

### 4.2 Stop, run failure and timeout

**Run liveness (Gateway).** A run is *live* while it is running: not stopped by a user, failed, timed out or completed. The Gateway checks that the run is live and the call is not `cancelled` at each of these points, and refuses with `run_not_live` otherwise:
- the tool-consent and context-consent mints;
- dispatch, ack and result;
- every agent-driven flow-D call;
- the approval resume of an agent-driven call.

**On Stop, run failure or timeout**, the Gateway reuses the cancellation the upstream Gateway contract already defines for a flag turning off. For every open app call of the run, it moves the state by CAS:
- `consent_pending` → `cancelled`; the consent can no longer be minted;
- `dispatched` → `cancelled`;
- `acked` → `cancelled` for a `read`, and `acked` → `outcome_unknown` for a `write`, which the reconcile read then resolves.

The same applies to a run that completes while calls are still open. In the same transaction, the Gateway also:
- withdraws pending context consents;
- invalidates pending `interaction_id` approvals of agent-driven calls;
- expires the run's "Open {app}" chips;
- closes the causal window at once (§4.D), with no grace period;
- opens a 5 s post-cancel window for the instance (below).

**Fencing rule.** Every liveness check is atomic with the state change it guards. Each check-side transition is a conditional write that requires the run's state to be live, made in the same transaction as the call-state CAS. Those transitions are:
- creating the call record at dispatch;
- either consent mint;
- the ack;
- accepting a result;
- claiming an `interaction_id` at resume;
- recording an agent-driven flow-D call.

The Stop sweep writes the run's state in its own transaction. Whichever commits second fails, so no call can be created or advanced after the sweep has committed.

**How the rule is made true.** Both sides touch the same run row, so neither can commit against a stale view of it.
- **The check side.** Each check-side transition either takes a share lock on the run row (`SELECT … FOR SHARE`) or conditionally bumps a run version, in the same transaction as the call-state CAS.
- **The Stop sweep** takes the exclusive lock on the run row, or bumps the version, before it moves the open calls.
- **Why this is needed.** PostgreSQL's default read-committed isolation needs this. Without it, a check-side insert of a new call record after reading the run as live, together with a sweep that updates only the calls it can see, is a write skew. SQLite's single writer gives the ordering by construction.
- **Concurrency tests on both editions:** Stop racing a personal-room dispatch, and Stop racing the recording of an agent-driven flow-D call. In each, either the call is refused or the sweep cancels it, and never neither. A side effect that has already started when Stop lands is reported, never undone: as `outcome_unknown` for a `write`, and in the audit for a flow-D server tool call that was already executing.

**Signals (requester-addressed, §4.1).**
- `app_tool.consent_withdrawn {call_id}` goes to every connection of the requester, and the host dismisses the prompt or chip on each device.
- `app_tool.cancel {call_id, reason: run_stopped | run_failed | run_timeout}` goes to the instance's connection. The host then:
  - closes the correlation entry for the in-flight host → view `tools/call`, so a late view reply is refused;
  - sends the base MCP `notifications/cancelled {requestId, reason}` (proposal: ext-apps defines no cancellation of its own for host → view `tools/call`);
  - for flow A only, sends `ui/notifications/tool-cancelled` (stable, #7).

**The signals are best-effort; the Gateway check is the authority.** A device that was offline or slow never gets the signal, but its later Allow, ack, result or agent-driven call is refused by the liveness check. No security property depends on a view honouring `notifications/cancelled`.

**Late results.** A result for a cancelled call is refused with `run_not_live` and never enters the run record. It is audited as `app_tool.late_result`, with metadata only. A late `write` stays `outcome_unknown` until reconciled.

**After the cancel.**
- **The refusal window.** For 5 s after a cancel (proposal, measured on the Gateway's clock), the Gateway refuses every flow-D call from that instance with `run_not_live`. The view's follow-on calls for the stopped work are therefore refused, not reclassified as app-initiated with the app's broader read authority.
- **After the window.** A flow-D call from the instance is app-initiated. It runs under the app's own authority (§6 "App → server tool"), never the agent's, and its sensitive calls still need the user's confirmation.

### 4.3 Third-party MCP `ui://` apps

Third-party `ui://` apps follow PRD R44 and the D23 amendment item 1:
- they run in lane 4 only, off by default;
- a workspace admin enables them per MCP server;
- they carry the "Unverified" label;
- they can call only their own server's tools, through the Gateway.

**What they get.**
- Flow A, owned by #7.
- #7's generic host methods: `tools/call` limited to their own server's tools whose visibility includes `"app"`, through the Gateway, and `resources/read` for their own server.
- Both follow §1.1: desktop only, after #158 closes, and never on web/PWA. Their egress allowlist is the server's declared `connectDomains` and `resourceDomains`, intersected with the workspace policy (docs/MCP.md).

**What they do not get.** They never register a bridge instance (§3, §6), so the Gateway refuses every reviewed-package flow in this note for them:
- flow B (app-registered tools), which needs a reviewed manifest;
- flow C (`ui/message`, `ui/update-model-context`), so they produce no `app_output`;
- flow D (manifest-scoped tool calls);
- flow E (media).

A `ui://` app that passes package review and is pinned or published becomes a reviewed package, and the package rules apply.

## 5. Threat model

| Threat | Mitigation |
| --- | --- |
| Malicious app | Opaque origin; content policy as one layer (it blocks fetches, but not the channels in §1.1); no IPC (#134 proof); method allowlist; manifest-bounded tools; Gateway-side enforcement; per-instance rate and size caps; host-mediated egress methods out of the catalogue |
| App exfiltrates data it was given (WebRTC STUN/TURN, preconnect, DNS, CSP-blocked navigations) | Data reaches a frame only on an engine where #158 has closed these channels (§1.1): a dedicated WebView2 environment, a deny-by-default egress proxy, `disable_non_proxied_udp`. Bridge ids stay `dark` until then. Web/PWA gets no bridge data in beta. Residual risk: the reviewed, manifest-declared origins, which the catalog review checks and every consent prompt names. Minimal data. Consents and grants decide what an app receives, not where it goes next |
| App data reaches admins, other members or channels through tool events or stored records | Metadata-only generic events and timeline items, stripped at the source; requester-addressed delivery that fails closed; no app tool names in shared-room channel progress; content readable only through the reconcile read. Shared-room flow B is held off by the `app_bridge_shared_rooms` switch, which cannot be enabled until the upstream timeline and transcript read-scope fixes are in the build (§4.1, §8) |
| Work continues after the user's Stop, or a stale consent dispatches | Gateway run-liveness check at consent mint, dispatch, ack, result, agent-driven call and resume; CAS to `cancelled` or `outcome_unknown`; consent withdrawn on every device; late results refused and audited (§4.2) |
| Cross-workspace leakage through a DM with a partner's agent | A cross-workspace DM is never personal; flows B to E are refused in external rooms until a bilateral app policy exists (§4.B) |
| Unverified third-party `ui://` app | Flow A and its own server's tools only; none of flows B to E; "Unverified" label; admin-enabled per server; desktop only after #158 (§4.3) |
| App output re-ingested as a person's post through a channel | `app` author kind; routing takes the sender kind and routes only humans (tracked upstream); `app_output` never mirrored to channels (§4.C) |
| Tool poisoning (frame rewrites a tool's description or schema; an update flips its class) | Agent sees reviewed manifest fields only; approval keyed on version and schema digest; update tears down old instances (§4.B) |
| Malicious agent output (a prompt asks to drive an app into a write) | App tool `write` class goes through the Gateway's approval policy; arguments are schema-validated; results go to the view as data only |
| Shared-room disclosure (another member steers the agent into reading the requester's app) | Requester consent before every agent-driven call in a shared room, bound to requester, tool and argument digest, single-use; the summary is written by the Gateway, never by the agent; "always allow" never satisfies it; others see status only (§4.B, §4.1) |
| Confused deputy, app side (the app borrows the user's power) | App-initiated calls run as **user ∩ manifest ∩ admin approval ∩ room binding**, never the agent's delegation |
| Confused deputy, agent side (the agent borrows the user's power through the app) | Agent-driven app calls run as **requester ∩ agent delegation ∩ manifest ∩ approval**; the Gateway derives the agent-driven state from its own call table, not from a client `call_id`; catalog default "not callable while agent-driven"; sensitive calls confirm with arguments (§4.D) |
| Egress through a declared tool's arguments | Calls whose arguments leave the workspace are sensitive and confirmed with the arguments shown; "always allow" never skips this (§4.D). The frame's own network channels are covered by the exfiltration row above |
| Approval or confirmation swap and replay | Gateway-minted single-use ids bound to an argument or content digest; resume runs the stored request; DM skip checked by the Gateway (§4.C, §4.D) |
| Forged or replayed tool result | Caller must be the requester and the current instance; state CAS; deadline; client delivers only after its own ack (§4.B, §6) |
| Replay | Per-document nonce; per-instance ids; call ids single-use; `Idempotency-Key` scoped to `(principal, route, key)` with a body hash; `outcome_unknown` never re-sent |
| Prompt injection through app output or app context | `app_output` and app context are never instructions; quoted with provenance; no auto-run; never mention-routed; `ui/message` role ignored; app context consumed only by its owner's synchronous runs (§4.C) |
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
| Instance register and renew | Flags; a desktop session audience, never a web/PWA session, and the `apps-lane4-isolated` client capability (§3, proposal); the install is a reviewed package, never a third-party `ui://` app; membership; install active and bound; room not external; lease current (renew from a superseded instance → `instance_superseded`) |
| Tool consent mint (`POST …/consent`) | `app_bridge_shared_rooms` on, otherwise `shared_room_unavailable`; caller is the verified requester of the call; call still `consent_pending` and unexpired; run live (§4.2); membership, flag, install binding and digest still hold; room still shared, not external; the consent is bound to the argument digest and `call_id`, single-use |
| Agent → app dispatch | Flag; run live; verified requester (§4.B propagation rules); agent delegation; install active and bound; room not external; tool in the reviewed manifest at the approved digest; instance owned by the requester and current; shared room → `app_bridge_shared_rooms` on (otherwise `shared_room_unavailable`, before any consent prompt), then a valid, unused requester consent for this call and argument digest (an "always allow" grant never counts); `write` → approval policy |
| Agent → app ack | Caller is the requester; `instance_id` is the dispatched, current instance; run live and call not `cancelled`; state CAS `dispatched → acked`; membership, binding, flag and digest; shared room → `app_bridge_shared_rooms` still on, otherwise `shared_room_unavailable` and the call is not delivered; room kind re-evaluated (shared without consent → `consent_required`; external → `external_room`) |
| Agent → app result | Caller is the requester; same instance, still current; run live and call not `cancelled` (otherwise refused with `run_not_live` and audited as a late result); CAS `acked → done`; before the deadline and not `outcome_unknown`; membership, binding, flag and digest; shared room → `app_bridge_shared_rooms` still on, otherwise the result is withheld from the run (`shared_room_unavailable`), and a `write` ends `outcome_unknown`, reported only to the requester; room kind re-evaluated (shared without consent → result withheld, `consent_required`); idempotency key scoped to `(principal, route, key)`, a different body hash → 409, keys kept at least 120 s |
| Reconcile read (`GET …/app-tool-calls/{call_id}`) | Caller is the call's verified requester, or the run's own agent; nobody else, including admins, through this route; returns the state and outcome; app data in the detail follows §4.1 |
| App tool event delivery | Every app-data event is requester-addressed and dropped when `recipient` is missing; generic run events and timeline items for app tools carry metadata only; no app tool name in shared-room channel progress (§4.1) |
| Run stop, failure or timeout | CAS of every open call of the run to `cancelled`, or `outcome_unknown` for an acked `write`; withdraw context consents, agent-driven `interaction_id` approvals and "Open {app}" chips; emit `app_tool.consent_withdrawn` and `app_tool.cancel` (§4.2) |
| App → server tool | Flag; the user's own permission for the underlying tool or connector; manifest ∩ admin approval ∩ visibility includes `app`; room binding; room not external; agent-driven state derived from the Gateway's call table (§4.D), and if agent-driven: run live, ∩ agent delegation and the catalog's agent-driven mark; a client `call_id` that is not live for the instance → `invalid_call`; within 5 s after a cancel on the instance → `run_not_live` (§4.2); sensitive → `interaction_id` confirmation |
| Approval resume | The `interaction_id` is unused, unexpired and bound to this principal, instance and argument digest; the stored request runs, not new arguments; flag, membership and binding rechecked; the instance still exists; for an agent-driven call, the run is live |
| App message post | Flag; membership; install bound; room not external; `confirmation_id` valid and bound to the content digest, or `dm_session_skip` only when the room is still a personal DM, the post has no attachment ids and it is not "Post and ask"; attachment ids owned by the poster and in the same room; author kind `app`; inert-content rules; recheck at publish if the scan is asynchronous |
| Context consent mint (`POST …/app-context-consent`) | `app_bridge_shared_rooms` on, otherwise `shared_room_unavailable`; caller is the verified requester and owner of the context; the run is that requester's, live and still waiting for the context; the consent prompt is unexpired; the stored context's SHA-256 is unchanged; membership, flag and binding still hold |
| Model context consumed by a run | Flag; run started by the context's owner under the §4.B propagation rules; instance live; install bound; room not external; shared room → `app_bridge_shared_rooms` on and a valid, unused context consent bound to requester, install, digest, `run_id` and the context's SHA-256, otherwise the run proceeds without it (`app_context_withheld`, with no prompt when the switch is off) |
| Media upload | Flag; quota; sniffed MIME; header caps; metadata strip; scan state (upstream attachment pipeline) |
| Media read by the app | Flag; a valid app media grant for this instance, attachment and principal; attachment in the instance's room; resource ACL (upstream ACL gate); the instance is a desktop registration (§1.1) |
| Panel open (client) | Client id and server flag, for visibility only; authority is the Gateway's register check above |

## 7. Audit and trace

- **Gateway spans** (bounded keys only):
  - instance: `app.instance.register`, `renew`, `supersede`, `expire`;
  - flow B: `app_tool.consent`, `app_tool.dispatch`, `app_tool.ack`, `app_tool.result`, `app_tool.reconcile`, `app_tool.open_requested` and the chip-click open;
  - cancel: `app_tool.cancel` with the reason (`run_stopped`, `run_failed`, `run_timeout`, `flag_off`) and the state it cancelled from, `app_tool.consent_withdrawn`, and `app_tool.late_result`;
  - delivery: a refused requester-addressed delivery (`recipient` missing or unverified) is recorded as a refusal, with metadata only;
  - flows C and D: `app.message_post` with the confirmation mode `user` or `dm_session_skip`, `app.context_update` (bytes only), `app.context_consent`, `app.tool_call`;
  - flow E: `app.media_upload`, `app.media_pick`, `app.media_capture`, and `app.media_read` with the grant source `pick` or `approved_input`.
- **Keys:** `install_id`, package version digest, tool, class, instance id, requester, initiator (`agent`, `app` or `agent_via_app`), causal `call_id`, consent or approval id, an HMAC of the argument or content digest (so an approval can be matched to what ran without storing the arguments), outcome, error code, bytes, sniffed MIME.
- **Never recorded:** arguments, message text, media bytes, file names, or the bridge session value.
- **Causal chain:** run → tool attempt → consent → dispatch → ack → result or outcome, plus approval and media children. Refusals, consent declines and timeouts, run-stop cancellations, late results, `outcome_unknown`, rate limits and teardown cancellations are recorded too.
- **Visibility of trace records.** Spans and timeline items carry metadata only (§4.1). The trace views listed under "Parity" below show them under their existing authorisation.
- **Client refusals.** At teardown the host reports bounded violation counts per `(install, version_digest)` (floods, forged session, unknown methods, oversize drops): counts only, no payloads. In development builds `onViolation` also logs locally.
- **Parity:** the same records in RGD, CCP and `dewee traces`.

## 8. Capability ids and flags (proposals)

| Client id (added by the #111 lane) | Server child (proposal) | Covers |
| --- | --- | --- |
| none: flow A uses #7's Apps host id | Upstream Apps host issue | Flow A |
| `apps-bridge-agent-tools` | `app_bridge_agent_tools` (upstream Gateway contract) | Flow B (draft spec) |
| `apps-bridge-messages` | `app_bridge_messages` | Flow C, including model context |
| `apps-bridge-tool-calls` | `app_bridge_tool_calls` | Flow D |
| `apps-bridge-media` | `app_bridge_media` (also needs the upstream attachment pipeline) | Flow E and the `blob:` view policy |
| none (server-only; the client learns it from the capability read, only to explain a refusal) | `app_bridge_shared_rooms` (upstream Gateway contract), default off, with its own kill switch | Shared-room flow B and shared-room context injection (§4.1, §4.B) |

- **The shared-room switch (`app_bridge_shared_rooms`, proposal).**
  - **Where it sits.** It is a child of both `app_bridge_agent_tools` and `app_bridge_messages`. It takes effect for a flow only while that flow's parent is also on.
  - **Default and kill switch.** It is off by default and has its own kill switch, which wins as at every other level.
  - **Prerequisite, checked by the Gateway.** The upstream fixes for timeline read scope and transcript read scope each register a capability marker in the Gateway build that contains them.
    - The flag service refuses to turn the switch on at operator or tenant level (`prerequisite_missing`) unless both markers are present.
    - If the switch is on but a marker is missing, for example after a rollback to an older build, the switch evaluates as off. That protects **only new calls**. It does not protect shared-room records already stored, which a pre-fix node would serve without the read limit.
    - Whether the switch can be enabled is therefore decided by the running code, not by a note.
  - **What a marker proves.** A marker proves only that a build contains the code that registered it, so the markers carry three rules (proposed for the upstream Gateway contract and both upstream read-scope issues):
    1. **Only enforcing code registers one.** The code path that enforces the read limit registers the marker, and only while that enforcement is unconditionally on. Code that is merely present behind a flag registers none. If the upstream timeline read-scope issue resolves by verification alone, with no code change, its marker is still added, next to a test that asserts the scope.
    2. **A test for each marker.** Each marker has a CI test, run on both the PostgreSQL and SQLite editions, that fails if the read limit is removed while the marker stays.
    3. **Fleet and rollback.**
       - The switch is enabled only once every serving node reports both markers. That is checked as a fleet-minimum version, or per node at the read path, not only on the node that evaluates the switch.
       - Once the switch has ever been on in a deployment, the rollout policy forbids rolling back past the markers.
  - **Personal rooms never imply shared rooms.** Enabling a bridge child for personal rooms never turns on shared rooms. With the switch off, a shared-room dispatch and both consent mints return `shared_room_unavailable` before any prompt is shown, and shared-room context is withheld. Ack and result check the switch too, so throwing its kill switch also stops an in-flight shared-room call (§6).
  - **The group-run fence is not relied on.** Shared rooms also need a verified sender for group runs (§4.B), and until that exists they already fail as `requester_unverified`. The switch does not rely on that fence.
- **Parent chain and precedence.** `first_party_clients` → the Apps host (#7, tracked upstream) → each bridge child. A parent that is off disables every child below it; the kill switch at any level wins; a tenant may only narrow what the operator enabled. Throwing the Apps-host kill switch stops B to E.
- **Every bridge id depends on #158.** Each of the four ids stays `dark` until #158 closes the §1.1 channels on desktop WebView2. After that, the Gateway registers instances only for desktop sessions that report `apps-lane4-isolated` (§3). The web/PWA host advertises none of the four ids in beta (§1.1).
- **Further dependencies.**
  - `apps-bridge-agent-tools` in shared rooms, and shared-room context injection under `apps-bridge-messages`, are gated by `app_bridge_shared_rooms`. Its prerequisites are the upstream timeline and transcript read-scope fixes, plus a verified sender for group runs (upstream Gateway contract).
  - `apps-bridge-messages` also waits on the upstream author-kind issue for the `app` author kind and sender-kind routing.
- **Recheck points.** At register and renew, both consent mints (including the shared-room switch), dispatch, ack, result, reconcile, approval resume, post and publish, upload, media read, and context consumption (§6). Run liveness is checked at the points listed in §4.2.
- **Revocation latency.** Server-side side effects stop at the next check. Client-only methods (`media/pick`, `media/capture`, `media/get` from the session store, the preview) learn of a flag-off from the capability read (tracked upstream) or from the next lease renewal, whichever comes first, so the bound is the lease length. A flag turning off tears down the matching methods on open panels; they then answer `-32601`.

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
  - `media/capture` refuses `audio` and `video`; an inline `audio` block is refused with `unsupported_media`.
  - On `app_tool.cancel` the correlation entry closes, `notifications/cancelled` is sent, and a later view reply is refused. On `app_tool.consent_withdrawn` the prompt is dismissed, and an Allow clicked afterwards sends nothing.
- **Web/PWA host adapter.** It advertises none of the four bridge ids, offers only the #133 baseline to a reviewed package, and renders no third-party `ui://` view.
- **Integration (desktop host adapter, Gateway fakes clearly marked).**
  - Flag off; parent kill switch thrown while a panel is open; denied; `approval_required` → confirm → resume; declined.
  - Shared room: a non-requester member's message causes a read call, and nothing reaches the room without the requester's consent; consent declined and timed out return typed refusals; a consent cannot be reused or applied to different arguments.
  - Revoke mid-call; panel closed mid-call (`outcome_unknown` for `write`, no re-send, reconcile shows the outcome).
  - Reopen (new nonce, nothing resumes); room and workspace switch; supersession shows "Open here".
  - Two tabs (newest wins); a superseded instance's result is refused.
  - A read dispatched in a personal room whose result arrives after a member joins is withheld with `consent_required`; with no panel open, no consent prompt is shown.
  - Shared room: declining the context consent runs the agent without the app context.
  - Group run in a shared room: the consent prompt, the "Open {app}" chip and `app_tool.call` reach the requester's desktop client over the desktop transport, and no other member's client.
  - Stop while a consent is pending on two of the requester's devices: both prompts are dismissed, and an Allow from either is refused.
- **Gateway (the upstream Gateway contract; every route here is a proposal).**
  - A result from a non-requester member, from a superseded instance, and after the deadline is refused.
  - Idempotency-key reuse across users and across bodies.
  - Resume with changed arguments, a reused `confirmation_id`, and a DM skip after a member joins are refused. A `dm_session_skip` post with an attachment id, and a "Post and ask" with `dm_session_skip`, are refused: "Post and ask" always prompts.
  - An update that flips a tool's class is not covered by the old approval.
  - The agent → app → read-tool chain under a narrower delegation is refused; an app call to an external connector prompts with the arguments.
  - Agent-driven state: a flow-D call sent without a `call_id` while an agent → app call is live on the instance is still checked against the agent intersection. A `call_id` that is not live for that instance is refused with `invalid_call`. After a cancel, no call is accepted as `agent_via_app`.
  - Who sees app data:
    - an admin WS client, a broadcast with no user id, and the web-chat SSE tap receive metadata only for app tools;
    - a timeline read by a non-requester member or an admin returns no app arguments, results or summaries;
    - a shared room mirrored to a channel shows no app tool name in its progress;
    - an app-data event with a missing `recipient` is not delivered at all;
    - the reconcile read refuses any caller other than the requester or the run's agent.
  - Run liveness:
    - Stop while a consent is pending: a later consent mint is refused with `run_not_live`, and nothing is dispatched.
    - Stop after ack: the instance receives `app_tool.cancel`; a `read` ends `cancelled`, and a `write` ends `outcome_unknown` and is reconcilable; a late result is refused and audited as `app_tool.late_result`.
    - Run failure and run timeout behave like Stop.
  - Room kinds: a DM with a partner workspace's agent is external, and flows B to E are refused with `external_room`; an "always allow" grant does not satisfy a shared-room consent.
  - The consent summary comes from the canonical arguments against the reviewed schema, not from agent text.
  - App context is not consumed by an async, scheduled or resumed run, nor by another member's run.
  - An `app` post containing `@agent …` is not routed by team-room routing and is not mirrored to any channel (tracked upstream). A remote image or link URI is refused. Inline binary in `/app-messages` (proposal) and in tool results is refused.
  - An agent-supplied attachment id is not resolved without a per-file approval; a grant for another room is refused.
  - Model context from a dead instance is not injected.
  - Instance registration from a web/PWA session is refused, and so is registration for a third-party `ui://` install.
  - Shared-room switch:
    - with `app_bridge_shared_rooms` off and the bridge on for personal rooms, a shared-room call is refused with `shared_room_unavailable` before any consent prompt; a direct consent mint is refused; shared-room context is withheld with `app_context_withheld`, and no prompt is shown;
    - turning the switch on is refused while either prerequisite marker is missing, or while any serving node lacks one;
    - throwing the switch's kill switch between consent and result withholds the result from the run, and a call not yet acked is not delivered;
    - each marker's CI test fails on both editions when its read limit is removed and the marker stays;
    - a build without the markers evaluates the switch as off.
  - A requester signed in to two workspaces: the consent prompt for workspace A reaches only that requester's connections in workspace A.
  - After a cancel, a flow-D call from the same instance within 5 s is refused with `run_not_live`.
  - A dropped instance connection is not rebound without an explicit attach by the owner from the same desktop session; the pending call ends `app_unresponsive` and is not re-sent.
  - A personal-room bridge "always allow" grant stops applying after a package update, and a lane-3 control grant never satisfies a bridge write approval.
- **Escape-style (desktop WebView2 harness per #134 and the #158 spike; web real browsers per #93 for the baseline methods only).**
  - The #134 probes re-run with the bridge live: no `invoke` and no `open_external`.
  - The #158 egress matrix with the bridge live and data in the frame, from the view and the proxy frame. Each check runs against both loopback and non-loopback sinks, plus a DNS sink, while a host-page control still reaches its sink:
    - WebRTC STUN over UDP, and TURN over TCP;
    - `<link rel=preconnect>` and `dns-prefetch`;
    - navigations the policy blocks: `location` on the frame and its parent, a meta refresh, and a repeated nested `<iframe src>` (TCP connection and DNS lookup);
    - DNS lookups for hostname targets.
  - With the egress proxy on: a manifest-declared origin is reachable, and an undeclared origin, a raw IP and a different port are refused; the view, the bridge and the host window keep working.
  - Forged and stale session; a message from a replacement document.
  - An undeclared tool; `tools/list` outside the manifest; `ui/message` claiming `role: "system"`.
  - Flood beyond limits; a 200 MiB `ArrayBuffer` while host heap growth is watched (proxy drops it); a Blob.
  - `getUserMedia` and `fetch` inside the view; handle reuse after a room switch.
  - A PNG decompression bomb; GPS or location metadata in JPEG, PNG, WebP, MP4 and audio fixtures does not survive.
  - The §8.1 `blob:` matrix per engine.
- **End to end (staging; bridge flows on the desktop host; the web/PWA host checks that the bridge stays off).**
  - The agent fills an app form and gets a result, in a personal DM and, with consent, in a shared room once the stored-record dependencies in §4.1 are resolved.
  - The app posts a chart image into a room, attributed, after confirmation.
  - The app calls a declared read tool, and a write tool that needs confirmation.
  - The user picks a chat image into the app.
  - The user presses Stop during an agent → app call, and the app shows the call as cancelled.
- **Security QA scope.** A re-review of this revision, then sign-off of §1.1 (including the independent review of the chosen lane-4 layout and its relay under the four-item spike sign-off), §4.1, §4.2, §5, §6, §8, §8.1, the media extension methods and the `ui/message` role deviation, with evidence, before any id leaves `dark`.

## 10. Ownership and order

- **Order.** On hold (see the top) until pre-build gate 5 passes on a revision of this note. Then it comes after #134, and depends on:
  - #93 (#133) for the bridge;
  - #158 for frame egress, which gates every bridge id (§1.1, §8);
  - #7 for flow A;
  - #121 for installs and bindings.

  No design-matrix row covers the bridge; it is a new owner request next to rows X12 (AGENT TOOL contribution), C44, X08, X13 and X27.
- **Pre-build gates** (PRD "Mini-app direction", status on the upstream Gateway contract):
  - (a) field names: closed; lane 4 keeps the ext-apps `2026-01-26` `ui/*` names (§1);
  - (b) WebView2 egress: answered, and the fix is #158 and its spike (§1.1);
  - (c) upstream facts: closed (§11);
  - gate 4 (lane-3 security QA): closed for personal-DM beta (#165); shared rooms need a separate re-QA;
  - gate 5 (re-read of this note): closed at `b71cd7c`.

  Per the PRD, no bridge implementation issue opens and no build lane starts until **all five** gates close and #158 is resolved. Passing gate 5 closes only the design re-read.
- **Client dependency:** #158 (spike in #173, which chose the separate-window shape; configuration record on #158, issuecomment-7336009530), a dedicated lane-4 WebView2 environment, a separate window, its own data folder, a deny-by-default egress proxy and `disable_non_proxied_udp`. It is required before any bridge id leaves `dark`.
- **Server dependencies:**
  - The upstream Apps host issue for flow A;
  - The upstream Gateway contract for B–E, including consent, grants, reconcile, run-liveness cancellation, requester-addressed delivery, metadata-only projection of app tool events, and the inert `app_output` kind;
  - The upstream author-kind issue for the `app` author kind and routing only human senders;
  - The upstream timeline read-scope issue for the read scope of run timelines, which shared-room flow B and shared-room context injection wait on (§4.1);
  - The upstream transcript read-scope issue for transcript read scope: app-tool content only for the requester and metadata only for others. Shared-room flow B and shared-room context injection wait on it too (§4.1);
  - The upstream Gateway contract for the `app_bridge_shared_rooms` switch and its prerequisite markers (§8), and for a verified sender in group runs, which shared rooms need (§4.B);
  - The upstream manifest-scope issue for manifest tool scope, version-pinned review and the agent-driven mark;
  - The upstream attachment pipeline for the media slice only.
- **Client files:**
  - the Apps lane owns `features/apps/panel/bridge*.ts` after #93 releases `panel/*`;
  - the relay integrator adds the `ClientMethod` entries and the desktop commands;
  - `contracts/app-view/` changes, including the proxy screen and the `blob:` vectors, go through the #93 lane.
- **Sandbox origin.** No production sandbox origin is configured yet. Prefer a separate registrable site from the app, so the view does not share a renderer process or parent-domain cookies with the host. This belongs to #93 and #134 and is recorded here for their QA.

## 11. Assumptions and gate results

**Assumptions**
- Native rooms (tracked upstream) are not live yet. Until then, "room" means the existing chat session, and `app_output` must exist in both.
- The relay has no media route today; only auth, me, workspaces, agents, sessions and chat routes were found on dewee `dev`.
- The existing chat media route does not meet the media rules above today; the gap and the reusable Gateway pieces are recorded on the upstream Gateway contract. Malware scanning on any media path is not verified yet; the upstream attachment pipeline owns it.
- The client has no Markdown, autolink or unfurl renderer today: on this branch, a search of the `.ts` and `.tsx` sources under `packages/` for markdown, autolink, linkify, unfurl and remark finds nothing, and no package manifest depends on a Markdown or linkify library. Other clients and channel adapters were not checked. The rules in §4.C are prevention for future renderers and for those surfaces.
- Whether the bridge's model providers accept dotted tool names was not checked; §4.B avoids dots, so the answer does not matter.

**Gate (b) result (the upstream Gateway contract, #158).** The frame's network is not closed by its content policy, and WebView2 cannot close it per frame. The design now follows the §1.1 egress model. #158's widened scope covers CSP-blocked navigations and DNS.

**Gate (c) results (upstream Gateway contract), replacing the two earlier verification tasks.**
1. **Mention routing for messages not written by a person.**
   - The Gateway core does not parse mentions; channel adapters do, and then call team-room routing.
   - That routing has no sender kind, so a post that a connector reports from a non-member account is routed as a person's post.
   - Only one adapter is shown to drop bot posts.
   - The author kinds are agent, human and system only.

   The design answers with the `app` author kind, routing by sender kind, and no channel mirroring (§4.C). The fix is tracked upstream.
2. **Who sees tool-call events.**
   - Tenant admins receive every agent event.
   - An event with no user id is broadcast tenant-wide.
   - Group runs carry the group key as their user id, so in a shared room only the web-chat SSE tap reaches the requester.
   - Tool calls and results are stored as run-timeline items, and the read scope of the timeline is unconfirmed.
   - Channels may post tool names as progress.

   The design answers with §4.1. The upstream items are the Gateway contract for delivery and projection, and two issues for timeline read scope and transcript read scope.

**Owner questions.** The three questions from the security revision are answered finally in §12.

## 12. Decisions

**Coordinator decisions (2026-12-02)**, answering the six original open questions on #151 under the owner's delegation:

1. **App media** goes through the upstream attachment contract, which sniffs the bytes and strips metadata, not through the existing media route. Text, tool calls and `app_output` do not wait for it.
2. **The host accepts only `ArrayBuffer`**, so it can size and check the bytes immediately. Apps convert a Blob before they send it.
3. **An app post never starts an agent run on its own.** A run starts only when the person picks "Post and ask".
4. **Personal DMs.** The person may skip the post confirmation for the current panel session only. The choice is reset when the panel closes and is never stored. Shared rooms always confirm.
5. **App-registered tools** (draft in MCP Apps) ship behind their own default-off flag. In shared rooms they are delivered only to the panel of the member whose turn started the run, the same rule as other app tool calls.
6. **`blob:` in the frame's image and media policy** is proposed, scoped to the view frame only. Security QA must approve it before it ships, together with the size, rate and image-dimension limits, whose final values come from staging measurements. Security QA found it acceptable under the conditions in §8.1.

Security QA of the protocol design runs before any bridge capability id leaves `dark`.

**Owner decision on shared rooms (2026-12-02), verbatim:** "Room chung: chọn (a) bắt người yêu cầu đồng ý trước mỗi lần agent đọc dữ liệu từ app". In a shared room, the requester consents before each agent-driven read of app data. The Gateway enforces it at dispatch; the consent is bound to the verified requester, app, tool and an argument digest, and is single-use; the prompt is host chrome shown only to the requester; denial or timeout returns a typed refusal to the agent. It is recorded on #151 and the upstream Gateway contract, and designed in §4.B.

**Final answers (decided 2026-12-02 under the owner's delegation; the owner can reverse each one).** The owner authorised the advisor to decide the remaining mini-app design points ("Advisor tự quyết những phần còn lại của thiết kế mini-app rồi chốt luôn"). The three answers that were provisional at `fdb3bc6` are now final, as recorded on #151, the upstream Gateway contract and in the D23 amendment:
1. **Media posts.** Every post that carries media shows the preview, including in a personal DM. The panel-session DM skip covers text-only posts, and the Gateway refuses it for any post with attachments (§4.C).
2. **Shared-room consent reach.** The consent covers agent-driven reads of app data, context the app pushes to the agent (§4.C), and agent-driven writes to the app (§4.B). Each consent is single-use, server-enforced, bound to the requester, app, tool and argument digest, and shown only to the requester. This widens the owner's choice (a), as item 2 of the D23 amendment records.
3. **First media slice.** It is images only. `media/capture` takes photos only, and inline audio is refused. Audio and video wait for Gateway metadata stripping, and PDF waits for verified scanning (§2, §4.E).

**Decisions after the gate-5 re-read (2026-12-02, under the owner's mini-app delegation; the owner can reverse each one):**
1. **Web/PWA.** In beta, lane-4 bridge data access is desktop-only. On web/PWA, a reviewed package renders only with no bridge data, or not at all, until egress is closed there. Untrusted lane-4 views stay off on web/PWA (#158 decision 4). The alternatives are listed in §1.1.
2. **Requester-only delivery** is enforced by the bridge on the Gateway (§4.1) and does not depend on the upstream timeline read-scope issue, which remains a dependency for timeline reads only.
3. **Lane-4 isolation on desktop** follows #158: a second WebView2 environment, a separate window by default, a deny-by-default egress proxy and `disable_non_proxied_udp`, proven by the spike first.

## 13. Security QA resolutions

Each blocker names where it is enforced, the check, and when it is rechecked.

**B1. Tool poisoning and version-pinned approval.** *Resolution:* enforced on the **server** at dispatch, with the client as a second filter. The Gateway lists to the agent only the reviewed manifest's fields at the instance's `version_digest`; the host turns the frame's `tools/list` into presence bits and discards its text. The approval key is `(package, version_digest, tool, class, schema digest)`, and dispatch requires the instance digest to equal the approved digest. Rechecked at dispatch, ack and result (digest), and at register (an update tears down old instances). See §4.B.

**B2. Shared-room disclosure.** *Resolution:* enforced on the **server** at dispatch, per the owner's decision. In a shared room the Gateway emits no `app_tool.call` until the verified requester has given a single-use consent bound to requester, install, digest, tool, argument digest and `call_id`; the prompt is host chrome delivered only to the requester (§4.1); denial and timeout return `consent_declined` and `consent_timeout`. The Gateway checks for a current instance first, so `app_not_open` never shows a prompt. Rechecked at dispatch (consent consumed, room kind decided by the Gateway), and at ack and result (membership, instance current, room kind re-evaluated: a room that became shared without consent withholds the result with `consent_required`). App context consumed by a shared-room run needs its own context consent, enforced when the run consumes it (final answer 2, §12). See §4.B and §4.C.

**B3. Confused deputy through the app.** *Resolution:* enforced on the **server** at the app tool call. The Gateway derives from its own call table whether an agent → app call is live on the instance (gate-5 S-2). Such calls are checked against requester ∩ agent delegation ∩ manifest ∩ approval, plus the catalog's agent-driven mark (default no), and audited as `agent_via_app`. Calls whose arguments leave the workspace are sensitive and need a trusted confirmation that shows the arguments; this, with catalog review, bounds a malicious app that waits out the causal window through declared tools. The frame's own network channels are bounded by §1.1 (gate-5 BL-1). Rechecked at the call and at approval resume. See §4.D.

**B4. Confirmation and approval integrity.** *Resolution:* enforced on the **server** at post and at resume. The Gateway mints `confirmation_id` and `interaction_id`, single-use, short-lived and bound to principal, instance, room, tool or post and a content or argument digest. Resume runs the stored request. The DM skip covers only a text-only Post, and the Gateway refuses `dm_session_skip` unless the room is still a personal DM, the post has no attachments and it is not "Post and ask" (gate-5 S-1). Rechecked at post, at publish after an asynchronous scan, and at resume. See §4.C and §4.D; media posts always preview (final answer 1, §12).

**B5. Inert `app_output`.** *Resolution:* enforced on the **server** at post, at routing and at fan-out, and on the **client** at render. `app_output` has its own `app` author kind, team-room routing routes only human senders (tracked upstream), and the kind is excluded from keyword and trigger parsing, extra notifications and automations, and is never mirrored to channels (gate-5 S-3). The Gateway accepts only plain text or restricted Markdown and `dewee-media:` attachments, and refuses every other URI scheme; nothing is unfurled. The host refuses the same schemes before posting and renders plain text. Rechecked at post and at publish. See §4.C.

**B6. Inline base64 bypass.** *Resolution:* enforced on the **client** at the bridge and on the **server** at the routes. The host routes every inline `image` block through the `media/put` pipeline and ignores the declared type, and refuses inline `audio` with `unsupported_media`, because the first slice is images only; the Gateway refuses inline binary on `/app-messages` (proposal), on app tool results and in model context. Refused outright while the media flag is off. Rechecked at upload and at post. See §2 and §4.E.

**B7. Chat media to the app.** *Resolution:* enforced on the **server** at every media read. The app read route requires a Gateway-minted grant `(instance_id, attachment_id, principal, expiry)` that exists only after the trusted picker or a per-file trusted approval, and the attachment must be in the instance's room. Agent-supplied attachment ids are never resolved without that approval. Rechecked at every media read; audited as `app.media_read` with its grant source. See §4.E.

**B8. Authority at ack, result and replay.** *Resolution:* enforced on the **server** at ack and result, and on the **client** at delivery. The Gateway checks the caller is the requester, the instance is the dispatched and current one, the state moves by CAS within the deadline, and membership, binding, flag and digest still hold; idempotency keys are scoped to `(principal, route, key)` with a body hash. The host delivers only after its own ack succeeds, only to its live instance, never from history or replay. A reconcile read, limited to the requester and the run's own agent, resolves `outcome_unknown`. The run must still be live at ack and result (gate-5 BL-3), and delivery to the requester does not use the run's user id (gate-5 BL-2). Rechecked at ack, result, resume and reconcile. See §4.B, §4.1, §4.2 and §6.

**SHOULD findings**
- **S1 (Transferable DoS):** addressed. `proxy.html` gets a screen before relay, and the host keeps its own (§2); the 200 MiB test watches host heap (§9).
- **S2 (prompt fatigue, timing, spoofing):** addressed in "Bridge hygiene" (§4).
- **S3 (instance and lease):** addressed. Registration happens whenever any bridge flag is on; supersession and expiry are full teardowns; `instance_superseded` (§3).
- **S4 (model context):** addressed. Untrusted wrapping, a visible chip, text only, rechecks at consumption, and a span (§4.C, §6, §7).
- **S5 (media formats):** addressed. PDF off until scanning is verified and download-only; text and CSV served as plain downloads; audio and video refused until metadata stripping exists; file names cleaned; upload only on Post; recheck at publish; older chat attachments that skipped the upstream attachment pipeline are refused to apps until reprocessed (§4.E). CSV formula escaping is not needed while CSV is download-only.
- **S6 (host preview decode):** addressed. Header parse before decode, and off-main-thread or sandboxed preview (§4.E).
- **S7 (teardown races):** addressed. Bridge generation, teardown-reply-only, ack after `initialized`, outcome surfaced later, Gateway refuses resume for a gone instance (§3, §4.B).
- **S8 (audit gaps):** addressed. Instance, consent, context, media read, pick and capture spans; confirmation mode; `agent_via_app`; argument HMAC; client violation counts at teardown (§7).
- **S9 (flags):** addressed. Parent chain, precedence, the full recheck list and the revocation-latency bound (§8).
- **S10 (requester propagation):** addressed. Synchronous child delegations inherit; async, scheduled and resumed runs are `requester_unverified`; steering by another member is covered by the shared-room consent (§4.B).
- **S11 (tool identity):** addressed. `app_<install>__<tool>` namespacing (gate-5 N-1), and flow D resolves `(server id, tool name)` from the manifest (§4.B, §4.D).

**NIT findings**
- **N1 (nonce leaves the client):** addressed. The session value never leaves the client; servers bind with `instance_id` (§3).
- **N2 (teardown id):** addressed. Teardown uses a host-issued id from the correlation table (§2).
- **N3 (errors to the frame):** addressed. Typed codes only; the permission-probing side channel is documented (§2).
- **N4 ("Open {app}" chip):** addressed. Rendered only from the typed event, only for a bound install, and not imitable by agent Markdown (§4.B).
- **N5 (egress methods):** addressed. `ui/open-link`, `ui/download-file` and `ui/request-display-mode` answer `-32601` until #7 defines them with a full-URL confirmation (§2).
- **N6 (same-site sandbox origin):** recorded for #93 and #134, which own the origin (§10). It is deferred from this note because no production origin exists yet.

**The review's open questions.** Q1 (mention routing for non-user messages, and rendering) and Q2 (visibility of tool-call events to every member) were verified by gate (c); §11 records the results, and §4.C and §4.1 act on them. Q3 (shared rooms) is answered by the owner's decision in §12.

### Gate-5 re-read of `fdb3bc6` (3 BLOCKER, 7 SHOULD, 6 NIT)

**BL-1. The frame's network is not closed.** *Resolution:*
- **Egress model (§1.1).** Every "no network" assumption is removed. The content policy is one layer, and the §1.1 channels stay open until #158 closes them. Any data delivered to a frame is assumed exfiltratable.
- **Desktop.** A dedicated lane-4 WebView2 environment: a separate window by default, its own data folder, a deny-by-default egress proxy allowing only manifest-declared origins, and `disable_non_proxied_udp` (#158 and its spike).
- **Gating.** Every bridge id depends on #158 (§8). Data into the frame is listed per host in §1.1.
- **Web/PWA.** Bridge data access is desktop-only in beta, decided, with the alternatives named (§1.1, §12). The Gateway registers instances only for desktop sessions that report the `apps-lane4-isolated` capability (§3, §6). The broker layout in the separate window is settled with the #158 spike (§1.1).
- **Threats and tests.** The exfiltration row is in §5. The tests add the #158 matrix: STUN and TURN over TCP, preconnect and DNS prefetch, CSP-blocked navigations, DNS, and loopback and non-loopback sinks (§9).

**BL-2. Requester-only delivery had no enforcement.** *Resolution:*
- **§4.1.** It defines "app data" and "metadata". The Gateway strips app data from generic tool events and timeline items at the source, so the admin bypass, broadcasts with no user id, the SSE tap and channels all receive metadata only. Shared-room channel progress never names app tools.
- **Delivery.** App data, consent prompts and "Open {app}" chips travel by requester-addressed delivery, keyed on the verified requester principal and never on the run's user id or group key. It fails closed (proposal, upstream Gateway contract).
- **Dependencies.** Delivery waits on nothing. Shared-room flow B and context injection wait on timeline read scope (tracked upstream) and on transcript read scope (tracked upstream) (§4.1).
- **Checks and tests.** §6 rows for event delivery and the reconcile read; tests in §9.

**BL-3. No stop or cancel path.** *Resolution:*
- **§4.2.** The Gateway checks run liveness at both consent mints, dispatch, ack, result, agent-driven calls and resume.
- **Cancellation.** Stop, failure or timeout reuses the flag-off cancellation of the upstream Gateway contract: CAS to `cancelled`, or `outcome_unknown` for an acked write. It withdraws prompts on every device and tells the instance through `app_tool.cancel`. The host sends `notifications/cancelled` and refuses the late reply. Late results are refused and audited.
- **Authority.** The signals are best-effort, and the Gateway check is the authority.
- **Rows and tests.** §6 rows, §7 spans and §9 tests.

**SHOULD findings**
- **S-1 (DM skip on the Gateway):** addressed. The Gateway refuses `dm_session_skip` for any post with attachment ids and for any "Post and ask" (§4.C, §6, §9).
- **S-2 (agent-driven state):** addressed. The Gateway derives it from its own call table on its own clock. A client `call_id` is correlation only, and one that is not live is refused (§4.D, §6, §9).
- **S-3 (`app_output` inertness):** addressed. The `app` author kind, routing by sender kind, no channel mirroring, and the upstream author-kind issue as a dependency (§4.C, §10, §11).
- **S-4 (third-party `ui://` apps):** addressed. They get flow A and their own server's tools through #7, under §1.1, and none of flows B to E (§4.3).
- **S-5 (personal rooms and cross-workspace rooms):** addressed. "Personal" requires the agent, the room and the install to share the install's workspace. A cross-workspace DM is external, and flows B to E are refused there until a bilateral app policy exists (§4.B, §6, §9).
- **S-6 (consent summary and "always allow"):** addressed. The Gateway writes the summary from the canonical arguments against the reviewed schema, and writes show the full arguments. "Always allow" never satisfies a shared-room consent, nor the sensitive-call confirmation (§4.B, §4.D).
- **S-7 (§6 rows):** addressed. There are rows for the tool-consent mint, the context-consent mint and the reconcile read (§6).

**NIT findings**
- **N-1 (tool naming):** addressed. `app_<install>__<tool>`, following the Gateway's `mcp_<server>__<tool>` convention, sanitised, with a proposed 64-character budget that implementation checks per provider (§4.B).
- **N-2 (gate (a) consistency):** addressed. A2UI `McpApp` data-path messages and the PRD's lane-4 data-model wiring are out of scope. The `experimental` member of `HostCapabilities` is confirmed in the stable spec, and nothing depends on its structure (§1).
- **N-3 (context consumers):** addressed. Stored app context is used only in its owner's synchronous runs (§4.C, §6, §9).
- **N-4 (stale sections):** addressed. The header, §10, §11 and this section are updated with the gate results and dependencies.
- **N-5 (parity):** addressed. See §14.
- **N-6 (images only):** addressed. `media/capture` takes photos only, and inline `audio` is refused (§2, §4.E, §9).

### Gate-5 round 2 (re-QA of `c4f0445` and `6fba0ed`: 1 BLOCKER, 1 SHOULD, 10 NIT)

- **R2-B1 (the shared-room hold is a Gateway switch):** fixed. A new server child, `app_bridge_shared_rooms`, is off by default and has its own kill switch. Its prerequisites are capability markers that the upstream timeline and transcript read-scope fixes register in the build. The flag service refuses to enable it while a marker is missing, and it evaluates as off without them (§8). §6 checks it in four rows: dispatch, the tool-consent mint, the context-consent mint and context use. §9 has the test. Enabling personal rooms never implies shared rooms (§4.B, §8).
- **R2-S1 (spike sign-off):** fixed. §1.1 lists the four items the #158 spike must satisfy: one instance per window, bound by window label; the relay command as the only grant, unreachable from either frame per the #134 probes; prompts only in the host window; and an independent review of the chosen layout. §9's security QA scope names that review.
- **R2-N1:** fixed. For 5 s after a cancel, the Gateway refuses flow-D calls from the instance with `run_not_live` (§4.2, §4.D, §6, §9).
- **R2-N2:** fixed. `recipient` is `(workspace, principal)`, and a connection must match both (§4.1, §9).
- **R2-N3:** fixed. A verified sender for group runs is listed as a dependency on the upstream Gateway contract, and shared rooms fail closed with `requester_unverified` until it exists (§4.B, §8, §10).
- **R2-N4:** fixed. A dropped instance connection fails closed as `app_unresponsive`. Only an explicit attach by the owner, from the same desktop session and workspace, rebinds delivery. Nothing is re-sent (§4.1, §9).
- **R2-N5:** fixed. The fencing rule makes every liveness check a conditional write in the same transaction as the call-state change it guards. A side effect that has already started is reported, never undone (§4.2).
- **R2-N6:** fixed. Flow-A and web/PWA gating are client rules, written as proposed acceptance criteria for #7, with an optional Gateway refusal of `ui://` `resources/read` for web/PWA sessions (§4.A).
- **R2-N7:** fixed. Registration requires a reviewed-package install, so a third-party `ui://` app never registers an instance, and the Gateway refuses flows B to E for it (§3, §4.3, §6, §9).
- **R2-N8:** fixed. The requester-only rule covers app tool events and records, not the agent's reply text (§4.1 rule 8).
- **R2-N9:** fixed. The B6 resolution routes inline `image` only and refuses inline `audio`. §1.1 no longer lists top or parent `location` as a confirmed channel, per the #158 correction, and the spike still tests it.
- **R2-N10:** fixed. A bridge "always allow" grant, if any, is keyed on `(principal, install, version_digest, tool, schema digest)`. A lane-3 per-control grant never applies to a bridge tool (§4.B, §9).

### Gate-5 round 3 (approved `b71cd7c`, gate 5 closed: 0 BLOCKER, 2 SHOULD, 1 NIT)

These follow-ups land in this note before any implementation issue opens. They do not reopen gate 5.
- **R3-S1 (what a marker proves):** done in §8.
  - A marker is registered only by code that enforces the read limit, and only while that enforcement is unconditionally on. If the upstream timeline read-scope issue is resolved by verification alone, it still adds a marker next to a test that asserts the scope.
  - Each marker has a CI test on PostgreSQL and SQLite that fails if the limit is removed while the marker stays.
  - The switch is enabled only once every serving node has both markers. Once it has been on, rolling back past the markers is forbidden.
  - "Off after a rollback" protects only new calls, not stored records.
- **R3-S2 (switch at ack and result):** done in §6 and §9. A call not yet acked is not delivered, and a result is withheld; a `write` ends `outcome_unknown`, reported only to the requester.
- **R3-N1 (how fencing is made true):** done in §4.2. A share lock on the run row, or a version bump, on the check side; the exclusive lock or bump in the Stop sweep. It is needed under PostgreSQL read-committed. Concurrency tests run on both editions.

## 14. Surface parity

The surface-parity tables live on #151 (client) and on the upstream Gateway contract; this note does not copy them. These are **proposed additions** to those tables, for their owners to apply. Every name is a proposal.

| Surface | Addition |
| --- | --- |
| Gateway API/RPC | Tool-consent and context-consent mints; reconcile read limited to the requester and the run's own agent; run-liveness checks and run-stop cancellation; requester-addressed delivery; metadata-only projection of app tool events and timeline items (upstream Gateway contract). The `app` author kind and routing by sender kind (tracked upstream). Timeline read scope (tracked upstream). Transcript read scope (tracked upstream). The `app_bridge_shared_rooms` switch with prerequisite markers, workspace-scoped `recipient`, and a verified sender for group runs (upstream Gateway contract) |
| CLI | Proposed N/A for the live consent, cancel and delivery transport, because it is an interactive panel flow. The rationale still has to be recorded on the upstream Gateway contract. Which CLI surface stops a run, and whether it triggers §4.2, is not verified |
| MCP | Base MCP `notifications/cancelled` from host to view for app-registered tools (draft spec, flag-gated). Third-party `ui://` apps limited per §4.3 |
| CCP / RGD / ACP | Metadata-only app tool events; consent, cancel, late-result and refused-delivery spans |
| Dewee client | Desktop: consent prompt with the Gateway-written summary and declared origins; dismissal on every device; cancelled-call state in the panel. Web/PWA: no bridge ids, and the panel shows the bridge as unavailable on this host |
| Conversation | Shared room: others see "Waiting for {requester}". Stop cancels the app call, and the requester sees the outcome privately |
| Docs | docs/MCP.md and the PRD network rule follow §1.1 when the docs PR for the mini-app direction lands |
| Traces | `app_tool.cancel`, `app_tool.consent_withdrawn`, `app_tool.late_result`, `app.context_consent` |
