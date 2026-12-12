# System architecture

## System boundaries

The Dewee client is one shared application, not a standalone multi-agent platform: Dewee Desktop and Dewee Chat (chat.dewee.sh/mobile PWA) ship together. Use Dewee's authoritative contracts. A new native collaboration module belongs to the Dewee service; an adapter invokes the existing Team Room orchestration path. A dedicated realtime transport is a delivery plane, never a second authorization authority. Device control and DevBox execution use separate brokers; neither is a chat message side effect.

```mermaid
flowchart TD
    CUI[Shared React application core] --> U[Dewee Desktop]
    CUI --> WEB[Dewee Chat web/PWA]
    WEB --> BFF[Scoped web BFF]
    BFF --> G
    WEB --> W
    U --> H[Tauri Rust host]
    H --> L[Scoped SQLite cache and OS keychain]
    H --> E[Edge and workspace discovery]
    H --> B[Local device broker]
    E --> G[Dewee Gateway / collaboration API]
    H --> W[Realtime gateway]
    G --> P[(PostgreSQL)]
    P --> O[Transactional outbox]
    O --> W
    O --> J[Bounded workers]
    W --> C[Valkey history and presence]
    G --> A[Existing Team Room coordinator and agent runtime]
    G --> D[DevBox session authority]
    D --> S[Session gateway and dedicated compute worker]
    S --> X[gVisor DevBox]
    H -->|authorized upload/download| M[Private object storage]
    J --> M
    B <-->|scoped outbound device relay| G
    B --> V[Trusted local execution providers]
    G -. separate isolated desktop gate .-> I[Isolated desktop worker and remote broker]
```

Arrows represent logical interactions; database commits, job processing and authorizations are detailed in [contracts](CONTRACTS.md), [realtime](REALTIME.md), [DevBox](DEVBOX.md) and [Computer Use](COMPUTER-USE.md). No implicit permission flows through the diagram.

## Ownership and planes

| Domain | Authority | Dewee client responsibility |
| --- | --- | --- |
| Users/workspaces/membership/roles | Dewee identity and policy | Display, scoped login, workspace selection |
| Rooms/messages/events/read state | Dewee native collaboration module | Projections, pending sends, offline cache |
| Agent runtime, tasks, knowledge, approvals | Existing Dewee services | Link and render authorized representations |
| Realtime | Transport provider + Dewee subscription authorization | Reconnect, replay, dedup |
| DevBox resources and sessions | Dewee and worker controller | Workbench renderer, scoped session input |
| Local device grants | Dewee policy AND broker/OS consent | Native trust UI and visible status |
| Extension catalog | Approved registry/operator policy | Local verify, install, enable, dispose |
| Attachments | Dewee metadata/ACL + storage provider | Authorized transfer and preview |

### Native rooms vs existing Team Room

Existing channel-derived rooms coordinate agent membership for an external conversation. Native rooms have human and agent participants with stable IDs and ACL. Do not mutate the old room constraints to shoehorn human members. Add collab rooms/members/messages/events/read-state/outbox; bind native room to coordinator using a typed adapter and explicit identity domain. Native messages become durable first; orchestration is a separate job. External channels are not automatically synced to native rooms; explicit binding, visibility rules, echo dedup, grants and failure behavior are required.

## First-party web and native onboarding and identity

See [ONBOARDING.md](ONBOARDING.md): use a first-party web BFF session or native OIDC client and separately audience-bound desktop session, then canonical workspace provisioning, setup plan and readiness. SSO access tokens are not API tokens. Do not duplicate identity/setup state. Hosted and self-hosted capabilities differ.

## Capability map

Which features a signed-in client shows comes from the server's capability read, `GET /api/client/v1/workspaces/{id}/capabilities`, for the signed-in principal and the open workspace. The web BFF reads it server-side through the Worker allowlist, and the desktop through the typed `client_capabilities` host command. `packages/core/src/server-capabilities.ts` holds the resolution table (`SERVER_ENTRIES`) and the map both hosts build.

- **Fail closed.** An id is `live` only when every server entry it needs is reported `on`. Signed out, a read in flight, a failed read, an entry the server does not report and an unknown state all leave it `gated`, with the reason the screen explains: pending (skeleton), off, forbidden, no access to the workspace, sign in again, no workspace open, not available, or could not check (Try again). A state this client does not know is shown as not available. The map never resolves an id to `demo`.
- **Entries.** Chat, agents and conversations need the `chat` group; the Usage & budget screen (`usage`) needs the `usage` group, the Knowledge screen (`knowledge`) the `knowledge` group, the Audit log (`audit`) the `activity` group and the Connectors screen (`plugins`) the `connectors` group. A kept id needs its own child entry and that entry's group, so a group flag alone never turns it on. An id without a wired client route is not in the table and stays `gated`. The server reports child entries as `features.<group>.children.<child>: {state}`, today `chat.run_status` and `chat.attachments`; one helper (`childEntries`) reads that shape and is the only code to change if it does.
- **Scope and re-reads.** The map is keyed by principal and workspace. A change drops the map at once, before the change is announced, so no previous workspace's or account's state is shown, and an answer for an earlier scope is ignored. It is read again after a new sign-in, and when a route answers `not_found`, `client_unavailable`, `scope_required`, `forbidden`, `membership_suspended` or 403. Refusals re-read at most once per 10 seconds (later ones in that gap coalesce into one read at its end, and a switch starts a new gap), because capability reads share the server's per-person read limit with the other client reads.
- **Older servers.** Only a clearly missing route falls back: a 404 page (no JSON error envelope), or a success answer that is a page (a non-empty body whose content type is not JSON). The Worker relays both as `client_api_unavailable`; the desktop host marks a success page `not_json`. The fallback is today's map: chat, agents and conversations on, everything else `gated`. A JSON error is the server's own answer and never falls back: `not_found` means the member is no longer in the workspace and shows "no access". Every other failure (5xx, a timeout, no answer, an empty body, a JSON body cut off, 401 or 403 on the read) stays fail-closed with its explained state.
- **Advisory only.** A route's refusal always reaches the screen, whatever the map says, and every route re-checks its scope, permission and flags.
- **Usage & budget (`usage`).** Both hosts carry the usage group's three reads (`GET …/usage`, `…/usage/quota`, `…/usage/caps`) under a strict allowlist and ask for the `usage` sign-in scope, which the server grants only while the group is on (an earlier sign-in gets `scope_required` until it signs in again). The screen's `usage.summary` reads the current UTC calendar month (`from` its first instant, `to` now, by agent) and shows the total cost, currency and each agent's cost; the usage answer names agents by id only, so a row is labelled from the agent list (`GET …/agents`, read beside it; its `id`) when that agent is listed there and the list can be read, and is otherwise shown as an unnamed agent. The agent read is bounded (`readUsageSummary`): it never fails the usage read, and once usage has answered it gets at most a second before it is cancelled and the rows go out unlabelled. Requests or errors are not shown as accepted or failed tasks. `data_through` is carried: the screen shows how fresh the numbers are, and a `null` (the server does not know) shows no freshness line. Its `quota.usage` (the limits card) reads the spend caps: the monthly cap is the tightest enabled workspace-wide monthly cost cap, in USD, or `null` ("No monthly cap set") when none is set; nothing else is derived. The same cap feeds the Spent / cap note when the summary is in the same currency. A run-origin-scoped cap still reads as workspace-wide until the client contract projects its run origin (nextlevelbuilder/dewee#4097). Caps are an owner-or-admin read, so a member's 403 shows "Only a workspace owner or admin can see spend caps." without a retry. `…/usage/quota` (today's totals, including `cost_today`, and per-requester rolling request windows; no cap amounts) is carried but no screen reads it yet. The mapping is `packages/core/src/client-relay.ts` (`currentMonthUsageQuery`, `agentNamesById`, `readUsageSummary`, `mapUsageSummary`, `mapUsageCaps`).
- **Knowledge (`knowledge`).** Both hosts carry the knowledge group's three reads under a strict allowlist: the document list (`GET …/knowledge/documents?filter=&limit=&cursor=`), one document (`GET …/knowledge/documents/{id}`) and the knowledge graph's entities (`GET …/knowledge/entities?query=&limit=`). Each query key is taken at most once and only in the shape the server accepts (`filter` empty, `shared`, `team` or `personal`; `limit` 1 to 100 for documents and 1 to 500 for entities; the server's opaque `cursor`; `query` at most 200 characters once trimmed). A document id is a UUID: the Worker decodes its path segment once, checks it and encodes it again; the desktop host takes it as a field and checks it. The knowledge search is a POST and is not carried, and no write is: adding a document and connecting Drive stay switched off with their reason. Both hosts ask for the `knowledge` sign-in scope, which the server grants only while the group is on. The server reports the group by its document read rule (the workspace owner, or a member with an explicit grant; an admin role alone is not enough), so the screen shows only while that rule admits the person; a 403 `forbidden` from a read says who can grant access and offers no retry, and `client_unavailable` shows the unavailable state. The screen's `knowledge.documents.list` reads 25 documents a page, newest change first, under a filter kept in the address (`?filter=`), and "Show more" follows the server's cursor, which belongs to that filter and page size. `knowledge.documents.get` (`/knowledge/{id}`) shows what the server sends: title, path, type, who it is for, when it was added and changed, the summary, and the text as plain text with secret-like spans already masked by the server. An empty text and a text not sent read differently. The server names no owner and no agents that read the document, so both read "Not reported"; only who it is for (its scope) is shown. Removing and re-sharing are not served and stay switched off. A missing document and one this person may no longer open are both `not_found` ("isn't available"). The open list and an open document are read again every 60 seconds and when the page becomes visible again, also after a passing failure (after a rate limit, not before the server's requested wait), and neither is kept once closed, so reopening reads afresh. A refusal, `not_found` or the group switched off on any read, a further page included, removes what was shown and drops it from memory, so a later passing failure cannot show it again; a passing failure keeps what was read with "may be out of date", and a failed further page keeps the pages already read. Reads go out even when the browser reports no network, so an offline read ends in a retry rather than a wait. Pages are read by offset, so a document is listed once where it first appears, and a further page that repeats one already listed reads the loaded pages again from the top. The entities read is carried but no screen reads it yet. The mapping is `packages/core/src/client-relay.ts` (`knowledgeDocumentsQuery`, `knowledgeDocumentIdOf`, `mapKnowledgeDocumentsPage`, `mapKnowledgeDocumentDetail`); the method names `knowledge.documents.list` and `knowledge.documents.get` are this client's proposal.
- **Audit log (`audit`) and Connectors (`plugins`).** Both hosts carry the activity group's feed (`GET …/activity?from=&to=&outcome=&actor=&action=&cursor=&limit=`) and the connectors group's reads (`GET …/connectors`, `GET …/connectors/{id}`, `GET …/installed?kind=`) under a strict allowlist; nothing else on these paths is carried, including the upstream's reconnect (a POST, answered 404) and its activity trace detail. Each activity key is taken at most once and only in the shape the server accepts: `from`/`to` a UTC date or an RFC 3339 time of at most 40 characters (`24:00:00` taken as the end of the day, as upstream does), with `from` not after `to` compared at whole seconds (a date widens to its whole UTC day); `outcome` `succeeded`, `failed`, `denied` or `unknown`; `actor` 1 to 128 characters with no control character and not only whitespace; `action` `^[A-Za-z0-9_.:-]{1,128}$`; the server's opaque `cursor` (`^[A-Za-z0-9_-]{1,200}$`); `limit` 1 to 100. The server reads an empty value as absent; this client refuses it instead. The connector list and detail take no query; a connector id is `mcp_<uuid>` or `channel_<uuid>` (the Worker decodes its path segment once, checks it and encodes it again; the desktop host takes it as a field). `installed` takes exactly one `kind`, `skill` or `package`. Both hosts ask for the `activity` and `connectors` sign-in scopes, which the server grants only while each group is on (servers from v3.68.0-beta.3 know them). The activity feed needs the observability read permission and the connectors reads the integrations permission; each installed kind also needs its own (skills: manage skills; packages: install packages), so one kind can be refused while the other shows. A 403 `forbidden` says who can give access and offers no retry; `scope_required` says the person has no access without naming who can grant it, and `client_unavailable` shows the unavailable state, neither with a retry.
  The Audit log's `activity.list` reads 50 rows a page, newest first, with the outcome filter kept in the address (`?outcome=`) and sent to the server; "Show more" follows the server's cursor, which belongs to that filter. The first page pins its end, so a later page can repeat a row only at the boundary of the older stretch: a row identical to one on an earlier page is dropped, and alike rows of one page are kept. Logs the server could not read (`unavailable_sources`) are named. The server filters each window it reads, so an empty page with a next cursor is not "no activity": the screen says nothing was found in the newest activity and offers "Show more"; an empty page with an unread log says nothing could be shown from the logs read. A row with an empty action or target type (a system event) shows "not recorded"; a malformed entry stays in the mapped list as `null`, so a page of only malformed entries is an unreadable reply rather than an empty one (the same holds for connectors and installed items). Rows are keyed by what the server sent plus an occurrence count, so a row's copy control keeps its event when a recheck adds rows on top. An actor with no name shows its kind with its id behind a copy control; an outcome this client does not know reads as unknown. Export is not served to this client and stays switched off. The Connectors screen's `connectors.list` shows each MCP server and channel with its transport, its status in words (nine statuses, and unknown for anything else), the last error code and, when the server says it needs reconnecting, a Reconnect control switched off with its reason. The server reports no version, summary or tool list for a connector, so none is shown; the conformance table stays demo-only. `installed.list` shows skills and packages in their own sections, each with its own state; package managers the server could not list are named, and a list the server cut short is marked. The connector detail read is carried by both hosts but no screen reads it yet. Every read is rechecked and withdrawn as the Knowledge reads are (60 seconds, on becoming visible, after a passing failure, not before a rate limit's wait; a refusal or the group switched off drops what was read from memory; a failed further page keeps the pages read and does not re-read them). Unlike the Knowledge list, a repeated activity row never causes a read from the top, because the feed's cursor pins its stretch. The mapping is `packages/core/src/client-relay.ts` (`activityQuery`, `mapActivityPage`, `mapConnectors`, `mapInstalled`); the method names `activity.list`, `connectors.list` and `installed.list` are this client's proposal.
- **Run in flight (`run-status`).** It needs the `chat.run_status` entry. The server reports it, off until its operator turns run status on; while it is not on, the id stays `gated` and nothing asks. Once the entry is on, each opening of a conversation reads `GET …/sessions/{session_key}/status` (`{running, run_id}`) once; a first read that fails, cannot be read or comes too late is asked again at 5 s, doubling to 30 s, until it answers or a run starts here. Every host takes a session key, in a body or this path, under one rule: at most 512 characters (code points), no slash, backslash, control character, dot segment, lone surrogate or `%` that does not begin a valid escape; in the path every byte outside `A-Z a-z 0-9 - . _ ~` is percent-encoded. The conversation list drops a key outside this rule, so every listed conversation can be read, sent to and stopped. A run this page did not start, or one cut off here that the server still reports, shows as "still answering" and is read again at 5 s, doubling to 30 s, also after an unreadable answer or a failed read, and after a rate limit's wait. These are background reads: the wrapper never retries them, and they never raise the rate-limit banner or mark chat degraded. Leaving the conversation cancels the read in flight. When the run ends, history is read for its answer and nothing is sent again. A 404 `unsupported` or `not_found`, the flag off, a denial, or a missing route turns the read off for that conversation while it stays open; reopening it asks again. The entry no longer being reported does the same. Then a run this page did not start can never be seen to end, so its placeholder gives way to history and the composer is free again. A run this page started keeps its own stream. Stopping a run this page did not start reads its status at once. Messages typed while offline wait for the status read asked on opening or on reconnecting, at most 5 s, and for a run it reports to end, before they are sent, though not past 30 s of every read of that run failing; while the read is off, refused or fails, they go out at once as before, and the server's refusal of a turn beside a run in flight stays the backstop. An unreadable answer, a failed read, or an answer that arrives after the run or conversation changed never clears a run.
- **Computer Use switch (`desktop-grants`).** The capability read also carries a top-level `computer_use: {state: "on" | "off", reason?}` beside `features` (a proposal the server drafts). Only that top-level field counts; a `features` group of the same name does not. Desktop grants on the Devices screen are shown only while it reads `on`; missing, unreadable, any other state or a failed read hides them. It turns nothing else on: `computer-use` (device control) has no server entry and stays dark, and demo builds keep `desktop-grants` dark.

## Device grants

The Devices screen lists the grants on the signed-in person's enrolled devices, grouped per device, under the same gate as the device list (so today only in a demo runtime), and only once that list was read. The wire shapes are upstream drafts; the client methods are proposals, and no host relays them yet.

- **Read.** `devices.grants.list` stands for `GET /api/client/v1/workspaces/{id}/devices/grants`, answering `{grants: [...]}` with `kind: "browser" | "desktop"`. `packages/app-core/src/features/sharing/grants.ts` checks every row: a browser or desktop row that breaks the shape is dropped and counted ("N grants couldn't be shown"), and a row of any other kind is shown read-only. Desktop rows are shown only while the Computer Use switch reads `on`, and a dropped desktop row is not counted while it is off. The scope is composed in the person's language from the structured fields; the server's English `scope_summary` is shown only for another kind, and only in English.
- **Revoke.** `devices.grants.revoke` stands for `POST …/devices/grants/{grant_id}/revoke` with `{grantId, idempotencyKey}`; a host sends `idempotencyKey` as the `Idempotency-Key` header. Only an active browser or desktop grant can be revoked, after a confirmation that names the agents, device and scope. The key is made when the person confirms, sent again by that action's Try again, and dropped when the dialog closes. The revoke is never optimistic or retried automatically: only an answer that returns this grant no longer active counts as done, anything else is an unknown outcome, and the list is read again either way. The device stays enrolled.

## Chat attachments

The composer attaches files only while the `attachments` id is live, which needs the server's `chat.attachments` child entry and the `chat` group. Without it the composer keeps its "off" control.

- **Two steps.** A file is uploaded on its own to the client relay's chat media route (`POST /api/client/v1/workspaces/{id}/chat/media`, one `file` part), and the server answers an opaque reference to its stored copy. The message then names its references in `media` on `chat/stream`. The server takes a file only with words: a message with files needs text.
- **Bounds.** At most 10 files a message, each 1 byte to 10 MiB, with a name of at most 255 characters. `packages/core/src/chat-media.ts` holds them, and each relay checks them again, so a file the server would refuse never leaves the device. The server checks every reference again when the turn runs, including that the file is the sender's own.
- **Web.** The page sends the file to the Worker (`/bff/api/workspaces/{id}/chat/media`) with the session's CSRF and account headers, and reports progress as its bytes leave the browser. The Worker reads the body only after the session and CSRF checks and takes only a multipart form. It forwards that form as the browser sent it, streaming, while it counts the bytes whatever length the request declares and stops the upload past the size cap (one 10 MiB file plus its form framing, answered 413). It does not parse the parts: the server checks the form, which must hold exactly one `file` part, and the file itself. An upload is given up when no bytes moved for 60 seconds, and in any case after 10 minutes, the desktop host's bound for the same file.
- **Desktop.** The WebView hands the host the file's bytes (`client_upload`), never a path: the host reads no file the WebView names. The host sends them as a form and reports progress as they leave. The main window leaves file drops to the WebView (`dragDropEnabled: false`), so a dropped file reaches the composer as data and the host is never handed its path.
- **Memory only.** Files and their references live in memory with the draft and the unsent message. A new conversation, account or workspace, a sign-out on purpose, or leaving the screen stops every upload and drops them. A reference is good only for the turn that uses it, so "Ask again" after a failed run sends the words only.
- **Not yet.** Camera capture, resumable uploads, previews and playback of sent files, and voice.

## Federation-ready collaboration

See [FEDERATION.md](FEDERATION.md): room ownership/home cell and issuer-qualified principals/resources in initial contracts; native local rooms remain default. Shared contexts use explicit bilateral relationships and resource-owner grants, not foreign tenant membership. Same-cell first, cross-cell relay later. Single authority per room, no global database or implicit cross-workspace access.

## Native MCP and portable plugin planes

See [MCP.md](MCP.md) and [PLUGIN-COMPATIBILITY.md](PLUGIN-COMPATIBILITY.md). Dewee owns MCP connection, identity, authorization, invocation/interaction ledger and durable task linkage; Dewee client hosts native schema forms and isolated MCP Apps, with negotiated vendor overlays. Portable Agent Plugins packages are canonical distribution, native contribution registry stays host-specific. Learn widget registry, typed action and snapshot/instance patterns from [Clarkcant](CLARKCANT-RESEARCH.md); do not port its legacy transport or duplicate runtime.

## Client layout

Use shared React DOM feature views on web/PWA and desktop, backed by a platform-neutral TypeScript core for feature flows, state/sync and extension registry. Only adapters call platform-specific APIs; keep web/desktop core state and domain logic independent of DOM. Web BFF uses same-origin secure HttpOnly cookies, CSRF/origin checks, current membership and typed operations; no Gateway master token, generic proxy or persistent browser bearer/refresh tokens. Browser transport/realtime uses authorized scoped tickets, same cursor/dedup semantics. Native Rust owns its credentials, IPC, device execution and SQLite. Web IndexedDB/memory caches obey policy; service worker caches public shell only by default. Remote brokers are reached through Gateway and preserve device consent/authority. Native mobile is independent Swift/Kotlin UI and client logic in [dewee-mobile-app](https://github.com/nextlevelbuilder/dewee-mobile-app); share approved versioned Gateway schemas, conformance fixtures, design tokens and semantics, not React code. Separate release gates do not block G7. No separate app backend or duplicate business logic.

- Local bundled React 19/TS/Vite shell, accessible design system, TanStack Query for server state, Zustand for transient UI state. Virtualized message timeline; ProseMirror/Tiptap candidate for composer; sanitized content.
- Rust host (Tauri 2) owns login/refresh, allowlisted IPC, typed Dewee client, OS keyring, network, scoped local persistence, update verification, file dialogs, notification bridge. No untrusted remote pages with privileged IPC.
- Separate least-privilege Rust Device Broker, trusted replaceable providers (Cua Driver candidate only), private authenticated IPC, typed protocol, capability discovery, adaptive resource locks, consent/stop UI and supervised lifecycle. Separate process alone is not a sandbox. Unified local/isolated protocol, independent trust domains; macOS/Windows/Linux capability-based. See [Computer Use](COMPUTER-USE.md).
- Workbench is first-party plugin with right sidebar, session tabs and xterm.js plus semantic chat. Runtime adapter execution resides in Dewee worker/guest, not renderer.
- Extension host owns registrations, dependency graph, lifecycle, typed events, UI slots. Core auth, storage policy, safety controls and updater cannot be replaced by plugins.

## Repository layout (target, not present yet)

```text
apps/web/                     web/PWA entry and BFF integration
apps/web-worker/              Cloudflare Worker: web/PWA assets and the server-side web BFF
apps/desktop/src/             desktop entry and native platform binding
packages/app-core/            shared React flows and platform-neutral TS logic
packages/dewee-client/        typed client interfaces and contracts
packages/platform-web/        browser transport/storage/notifications
packages/platform-native/     Tauri IPC adapter
apps/desktop/src-tauri/       native host and capability declarations
crates/dewee-client/          typed transport/auth abstraction
crates/sync-engine/           cursor and pending-send state machine
crates/local-cache/           encrypted/policy-aware cache
crates/device-broker/         broker process and grants
crates/os-adapters/           platform-specific provider traits/adapters
crates/protocol/              generated wire types and validation
packages/ui/                  accessible design system
packages/contracts/           generated TS types
packages/extension-sdk/       manifest, registry, typed APIs
extensions/                   official modules, example bundles
contracts/                    canonical schemas, fixtures and version rules
tests/                        e2e, fault, contract, benchmark fixtures
packaging/                    installers, release metadata
docs/ and plans/              specifications and phase plans
```

Start with a thin shared shell and two build targets, one SDK package and minimal adapters; extract modules as ownership boundaries become real. No empty scaffolding or microservices merely to match this tree.

## Stack and evolution

Tauri 2/Rust and React/TS are preferred pending a cross-platform spike. PostgreSQL 18 (match deployed supported Dewee), SQLite local, Go HTTP collaboration in Dewee, Centrifugo/Valkey candidate realtime, PostgreSQL outbox first; NATS JetStream only when justified. R2/S3 private objects, FFmpeg/libvips sandboxed media, FTS first with optional pgvector. Edge may be Cloudflare; self-hosted works without it. Keep protocol DTOs versioned and language-neutral, generate types from shared contract fixtures. Keep SDK and broker narrowly typed. No arbitrary remote native command bridge.

## Failure isolation

AI provider outage does not block human messages. Realtime outage does not undo committed data; client reconciles through API. Cache loss forces authoritative fetch; cache cannot grant rights. Storage outage blocks new attachments only. DevBox failures affect sessions, not messaging. Revocation and emergency stop use an independent priority lane; never wait behind model jobs. Per-cell admission and quotas prevent noisy neighbors. See security spec for boundaries.

## Decision records

The decision IDs in [DECISIONS.md](../DECISIONS.md) are the initial ADR register. Each new irreversible change should have its own ADR under [adr/](adr/README.md) and evidence in the implementation plan. Do not claim implementation from this design.

## Independent multimodal live plane

See [Multimodal Live Workspace](MULTIMODAL-LIVE-WORKSPACE.md). Client uses scoped media transport/session, typed discovery/actions and existing Gateway authority. WebRTC/SFU, LiveKit/Gemini candidates require L0; media frames never durable chat. Server task/room/approval/knowledge remain canonical; adaptive/consent and retention enforced server-side. No new backend or mobile React UI.
## Adaptive Intelligence (independent post-MVP lane)

[ADR 0015](adr/0015-adaptive-intelligence.md) and [design](ADAPTIVE-INTELLIGENCE.md): Gateway owns decision contracts, routing, policy, task and outcome. Client preserves native/host boundaries, scoped revision-safe interaction and typed capabilities. Optional supervised desktop execution node with one proven adapter, not a new server. No competing decision engine.
