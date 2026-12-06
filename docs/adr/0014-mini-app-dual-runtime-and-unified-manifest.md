# ADR 0014: Unified Dual-Runtime Mini-App Architecture, WebMCP-Compatible SDK, and Canonical UI Manifest Overlay

- **Status:** Proposed — Wave 0 baseline (owner direction confirmed 2026-12-06; awaiting independent architecture/security review before Wave 1 implementation)
- **Date:** 2026-12-06
- **Extends / Aligns:** [ADR 0004](0004-plugin-kernel.md) (Plugin-first trusted kernel), [ADR 0011](0011-native-mcp.md) (Native MCP host), [ADR 0012](0012-portable-plugins.md) (Portable Agent Plugins), `DECISIONS.md` (D23 and 2026-12-02 amendment), `docs/PRD.md` ("Mini-app direction: generative UI"), `plans/reports/261202-0950-design-mini-app-host-bridge.md` (#169), `plans/reports/261202-1130-design-lane3-composition-security-controls.md` (#165)
- **Upstream & Sibling Coordination:** `nextlevelbuilder/dewee` (ADR-036 Bidirectional WebMCP, `docs/webmcp-threat-model.md`, `#3419`, `#3441`, `#3232`, `#3233`, `#3234`, `#3463`); `nextlevelbuilder/dewee-mobile-app` (`MD10`, `#6`, `#16`, `shared/tokens/dewee-tokens.json`)
- **Tracked Client Issues:** `#7`, `#93`, `#117`, `#120`, `#121`, `#151`, `#158`, `#175`, `#176`, `#177`, `#212`

> **Proposal notice:** Everything introduced by this ADR — including `contracts/dewee-client-ui.schema.json`, `@dewee/app-sdk`, feature flag names, and CLI/MCP surfaces not yet shipped — is a **proposal** until implemented, independently reviewed, and verified against staging and real-engine gates. Existing implemented behavior is explicitly distinguished below.

---

## 1. Context & Empirical Constraints

Dewee's product goal is a unified, conversation-native interaction model where:
1. Agents render **Generative UI** directly inside conversations as interactive widgets;
2. Agents compose predefined widgets into interactive **Mini-apps** (right sidebar on desktop/web, bottom sheet or fullscreen on mobile);
3. Agents can control open Mini-apps and receive bounded structured/media output back in the conversation;
4. Agents and developers can create new reusable widgets and Mini-apps, save them personally, or publish/share them into a Workspace Library or Community Store;
5. `dewee-mobile-app` (native Swift/Kotlin) consumes the same contracts without duplicating business logic or drifting into a hybrid shell.

### Verified Gaps & Empirical Evidence (2026-12-06)

Four verified engineering facts across the repositories rule out a naive "make every mini-app and inline widget a WebMCP webapp iframe" architecture:

1. **WebMCP native browser support (`dewee` ADR-036, verified on Chrome 158):**
   - `document.modelContext` is live only on Chrome 152+ with `--enable-features=WebMCP` or an Origin Trial (`navigator.modelContext` was removed in Chrome 152).
   - **WebKit (Safari, macOS `WKWebView`, iOS `WKWebView`, Linux `WebKitGTK`) opposes and does not implement WebMCP**; Firefox does not implement it.
   - Phase 1 WebMCP is restricted to the top-level document frame (cross-origin iframe tools are excluded; `dewee/docs/webmcp-threat-model.md` T6).
   - Therefore, mini-app internals cannot rely on native `document.modelContext` as their cross-platform wire protocol.

2. **WebView egress cannot be closed by CSP alone (`#158` & spike PR `#173`, verified on WebView2 158):**
   - `contracts/app-view/proxy.html` + `APP_VIEW_CSP` (`connect-src 'none'`, `frame-src 'none'`) stop fetches, XHR, and frame loads, but **do not stop WebRTC (STUN/TURN), `<link rel=preconnect>`, DNS prefetch, or TCP/DNS connections from CSP-blocked navigations**.
   - Closing all tested egress channels on Windows WebView2 required a dedicated WebView2 environment with its own data folder, a deny-by-default host egress proxy (`--proxy-server` + `--proxy-bypass-list=<-loopback>`), and `--webrtc-ip-handling-policy=disable_non_proxied_udp` in a **separate window** (`#173`).
   - Equivalent engine-level evidence does not yet exist on macOS `WKWebView` or Linux `WebKitGTK`, and no engine control exists on Web/PWA.

3. **Manifest & extension fragmentation across the current `dev` tree:**
   - Three incompatible manifest shapes exist today:
     - `contracts/extension-manifest.schema.json` (draft v1: `kind: "declarative"`, array `contributes: [{point, id, template}]`);
     - Placeholder `dewee.app.json` in `packages/app-core/src/screens/app-sdk/index.tsx` (`renderer: "catalog"`, object `contributes: {dock, widgets, commands, agentTools}`);
     - `Agent Plugins 1.0.0` (`plugin.json` + `mcp.json` + `skills/` + reverse-domain overlay) specified in `docs/PLUGIN-COMPATIBILITY.md`.
   - Meanwhile, `packages/app-core/src/features/conversation/widgets/widget-view.tsx` uses a hard-coded `switch (data.kind)` over 13 demo widgets and `packages/app-core/src/features/conversation/mini-app-panel.tsx` hard-codes `StockApp`, with no live Extension Kernel (`activate`/`register`/`dispose`) yet.

4. **Native mobile constraints (`dewee-mobile-app` `MD10`, `#6`, `#16`):**
   - Mobile is strictly native Swift/SwiftUI and Kotlin/Compose (no React UI reuse, no hybrid main UI).
   - Inline conversation widgets and composed mini-apps must render natively for 60/120fps scrolling, VoiceOver/TalkBack, Dynamic Type, offline resilience, and Apple App Store Guideline 2.5.2 compliance (restricting unreviewed downloaded executable code).

---

## 2. Decisions

### Decision 1 — Dual-Runtime Architecture (Surface × Renderer × Tool Bridge)

Preserve and unify the four trust lanes from `docs/PRD.md` by separating **Surface Hosts**, **Pluggable Renderers**, and **Tool Bridges** behind one Gateway-owned contract:

| Layer | Responsibility | Implementations |
| --- | --- | --- |
| **Lane 1 (Trusted Host Chrome)** | Auth, credentials, consent/approval prompts, provenance badges, Emergency Stop. Never replaceable or imitable by any app/widget. | Desktop/Web core (`app-core`) and native Mobile UI (SwiftUI / Compose). |
| **Default Runtime — Declarative (Lane 2/3)** | Inline Generative UI widgets, room pins, and agent-composed Mini-apps. Zero executable code; Gateway compiles A2UI 1.0 compositions against the signed Core Catalog, maintains versioned state + sticky provenance labels (`#165`). | React native renderer (`packages/app-core`, `#175`/`#176`); native SwiftUI/Compose renderer (`dewee-mobile-app#16`). |
| **Escape-Hatch Runtime — Sandboxed Webapp (Lane 4)** | Rich interactive webapps (charts/canvas/maps/editors), third-party MCP `ui://` apps, and agent-generated custom code widgets that the Core Catalog cannot express. | Isolated MCP Apps sandbox proxy (`contracts/app-view/`) with `2026-01-26` JSON-RPC bridge (`#133`/`#134`/`#151`/`#177`) and isolated `WKWebView`/Android `WebView` (`dewee-mobile-app#6`). |

**Why this resolves the tension:** 90% of Generative UI and agent-composed right-sidebar Mini-apps run in the Declarative Runtime — immediately portable across Web/PWA, Windows/macOS/Linux Desktop, and iOS/Android Mobile with zero iframe overhead and zero `#158` egress blocker — while Lane 4 remains available where arbitrary web UI is genuinely needed.

```mermaid
flowchart TB
    GW["Dewee Gateway (Single Authority: Policy, ACL, Compiler, Signing, Store, Trace)"]
    subgraph HOST["Client Host (app-core | Swift/Kotlin Core)"]
        KER["Extension & Widget Kernel (activate / register / dispose by generation)"]
        SUR["Surface Hosts: Inline | Right Sidebar (340-480px) | Sheet | Fullscreen | Pop-out"]
        L1["Lane 1 Trusted Chrome (Consent, Approvals, Stop)"]
        L3["Declarative Renderer (A2UI 1.0 + Signed Core Catalog)"]
        L4["Sandboxed Webapp Renderer (MCP Apps 2026-01-26 Proxy)"]
    end
    subgraph APP["Sandboxed Webapp Bundle"]
        SDK["@dewee/app-sdk (WebMCP-compatible registerTool API)"]
        TR["Transport: MCP Apps JSON-RPC (sandbox) | document.modelContext (Chrome)"]
    end

    GW <--> KER
    KER --> SUR
    SUR --> L1
    SUR --> L3
    SUR --> L4
    L4 <--> TR
    SDK --> TR
```

---

### Decision 2 — WebMCP-Compatible DX over MCP Apps Transport (`@dewee/app-sdk`, proposal)

Mini-app webapps speak **MCP Apps (`io.modelcontextprotocol/ui`, `2026-01-26`)** over the host `postMessage` bridge as their mandatory cross-engine transport. To give developers and Dewee agents first-class WebMCP ergonomics without breaking WebKit/Firefox/iOS:

1. **Client SDK (`@dewee/app-sdk`, proposal):** Exposes a lightweight, W3C WebMCP-aligned registration API inside the webapp:
   - `registerTool({ name, description, inputSchema, annotations, execute }, { signal })` (mirroring the Chrome 152+ `AbortSignal` lifecycle verified in `dewee` ADR-036).
   - `getHostContext()` / `onHostContextChanged()` (theme, locale, `displayMode`, `viewportClass`).
   - `postAppOutput()` (`ui/message`), `updateModelContext()` (`ui/update-model-context`), `callServerTool()` (manifest-scoped `tools/call`), and `media` helpers (`x-dewee/media/*` when negotiated).
2. **Dual-target transport inside `@dewee/app-sdk`:**
   - **Inside a Dewee Mini-app sandbox:** `registerTool` translates to MCP Apps JSON-RPC (`tools/list` presence + `tools/call` handler + `notifications/cancelled` mapped to the tool's `AbortSignal`). Works identically on WebView2, `WKWebView`, `WebKitGTK`, Android `WebView`, and all PWA browsers.
   - **When opened standalone in a WebMCP-capable Chrome browser:** `@dewee/app-sdk` passes through to native `document.modelContext.registerTool` so `dewee`'s Managed/Connected Chrome WebMCP consumers (ADR-036) can drive the same webapp with zero code duplication.
3. **Security parity with `dewee/docs/webmcp-threat-model.md` and `#169`:**
   - `annotations` (`readOnlyHint`, `consequentialHint`, `untrustedContentHint`) are **advisory only** and never bypass Gateway approval (`T2`).
   - For reviewed packages, tool names/descriptions/schemas shown to the model come strictly from the Gateway's **reviewed manifest pinned to `version_digest`**; runtime `tools/list` contributes only a presence bit (`#169` §4.B, B1).
   - For unreviewed Personal DM draft previews (Decision 4), the Gateway labels every tool as untrusted/draft and requires explicit per-call user confirmation outside the frame.

---

### Decision 3 — Risk-Tiered Egress Model for Lane 4 (Tier 4a vs Tier 4b)

Rather than treating all sandboxed webapps as equally risky, the manifest declares an explicit `runtime.egressTier`:

| Tier | `runtime.egressTier` | Network Policy | Intended Use | Embedding Target |
| --- | --- | --- | --- | --- |
| **Tier 4a (Zero-Egress)** | `"none"` (`egressOrigins: []`) | Frame has **zero direct network egress**; all workspace/external I/O routes through Gateway-authorized MCP tools over the bridge. | Agent-generated custom code widgets (L3), pure visualization/interactive mini-apps, internal tools. | Desktop: isolated engine environment with deny-all loopback proxy + `disable_non_proxied_udp` (Windows WebView2 first; macOS `WKWebView` & Linux `WebKitGTK` parity spikes required before enabling there). Goal: docked companion/sidebar UX once engine isolation passes independent QA. |
| **Tier 4b (Declared-Egress)** | `"declared"` (`egressOrigins: [exact https://…]`) | Engine egress proxy denies by default and allows only manifest-declared, Gateway-reviewed HTTPS origins. | Third-party MCP `ui://` apps and external SaaS webapps requiring direct CDN/API calls. | Desktop: separate WebView2 window per `#158`/`#173` (no `tauri/unstable` on main window). Web/PWA: stays off for bridge data in beta (`#169` §1.1, D23 point 6). |

**Unchanged hard gate:** No third-party or bridge-data Lane-4 view opens on any engine until `#158` closes every tested egress channel on that engine with reproducible evidence and independent QA sign-off.

---

### Decision 4 — 3-Tier Composable Widget & Mini-App Ecosystem (Beta Scope Confirmed)

Confirmed by product owner (2026-12-06): **Beta supports L1 + L2 (full save/publish lifecycle) AND L3 Agent-generated custom code widgets scoped to Personal DM draft preview + Workspace-internal save/publish** (Community Store publishing for L3 stays post-beta).

| Tier | Author | Runtime | Beta Capabilities | Governance & Signing |
| --- | --- | --- | --- | --- |
| **L1. Core Primitive Widgets** | Dewee | Declarative (Lane 2) | Built-in catalog (`text`, `table`, `chart`, `form`, `list`, `board`, `calendar`, `checklist`, `compare`, `metric`, `status`, `file`, `media`, `button`, layout primitives). | Compiled rules + signed by Dewee **catalog key** (`purpose: "catalog"`). |
| **L2. Composed Widgets & Mini-Apps** | Agent or User (composing L1/L2) | Declarative (Lane 3, A2UI 1.0) | Create/patch in Personal DM; save personally & pin to Dock; publish reusable widgets or mini-apps to **Workspace Library** and **Community Store** (`#117`). | Personal copies need no review (effects still checked by Gateway). Workspace/Community publish strips all data into typed `{dewee_placeholder}` (`#165` B9), requires literal preview + Admin/Dewee approval, and signs with deployment/composition key (`purpose: "composition"`). |
| **L3. Agent-Generated Custom Code Widgets** | Agent or Developer (HTML/JS/CSS + `@dewee/app-sdk`) | Sandboxed Webapp (Lane 4, Tier 4a `egressTier: "none"` by default) | **Beta scope:** (1) **Draft preview in Personal DM only** inside a zero-egress sandbox, badged `Draft · Unreviewed`, zero silent room reads, per-action trusted confirmation; (2) **Save/Publish to Workspace-internal Library** after package validation, permission diff, and Workspace Admin review/signing. **Community Store L3 publish is post-beta.** | Agent can **draft** only; never self-installs or widens permissions. Workspace publish wraps the bundle as Agent Plugins 1.0.0 + `dewee-client-ui.json`, runs static/CSP/schema/size checks, pins `version_digest`, and signs with the Workspace deployment key (`reviewScope: workspace`). Revocable immediately via Gateway denylist. |

**Beta cross-lane boundary preserved:** In beta, a Lane-3 declarative surface still accepts no Lane-4 reader/writer on its data model (`lane4_not_allowed`, `#165` §2 rule 4). Composing an L3 webapp widget inside an L2 declarative surface waits for the post-beta `app:{install, digest}` provenance design and independent re-QA.

---

### Decision 5 — Unified Packaging & Manifest Overlay (`contracts/dewee-client-ui.schema.json`)

End the 3-way manifest fragmentation immediately:

1. **Canonical portable package format:** **Agent Plugins 1.0.0** (`plugin.json` + `mcp.json` + `skills/`), unchanged from ADR 0012 and `docs/PLUGIN-COMPATIBILITY.md`.
2. **Single Dewee client UI overlay:** `contracts/dewee-client-ui.schema.json` (proposal v1), carried either inline under `extensions["sh.dewee.client"]` in `plugin.json` or as `dewee-client-ui.json` at the package root.
   - **Supersedes** `contracts/extension-manifest.schema.json` (draft v1) and replaces the placeholder `dewee.app.json` shown in `packages/app-core/src/screens/app-sdk/index.tsx`.
   - All existing draft contribution points (`navigation.view@1`, `room.panel@1`, `conversation.card@1`, `command.palette@1`, `settings.section@1`, `artifact.preview@1`) map cleanly into `surfaces.*` (`rightSidebar`, `inlineWidgets`, `roomPin`, `navigationView`, `commandPalette`, `settingsSection`, `artifactPreview`), while `events.subscribe@1` maps to `permissions.events` and `action.invoke@1` maps to `tools.consumes`.
   - All regex patterns in the schema are **RE2 and ECMA-262 compatible** (no lookaheads), ensuring identical validation in Go (Gateway: `google/jsonschema-go` / `santhosh-tekuri/jsonschema`), TypeScript (Desktop/Web), Swift (iOS), and Kotlin (Android).
   - **A schema-valid manifest grants zero permissions.** Signatures, digests, effective authority, and policy are enforced exclusively by the Dewee Gateway.

---

### Decision 6 — Client Extension Kernel (`packages/app-core`)

To honor [ADR 0004](0004-plugin-kernel.md) and `docs/EXTENSIONS.md`, Wave 1 introduces a real client kernel inside `packages/app-core`:
- **`WidgetRegistry`:** Replaces the hard-coded `switch (data.kind)` in `packages/app-core/src/features/conversation/widgets/widget-view.tsx`. Built-in L1 widgets register through the same typed contract as L2 composed widgets and (when enabled) L3 sandboxed widgets.
- **`MiniAppRegistry` & `SurfaceHost`:** Replaces hard-coded `StockApp` in `packages/app-core/src/features/conversation/mini-app-panel.tsx`. Decouples surface placement (`inline`, `sidebar`, `sheet`, `fullscreen`, `window`) from renderer selection (`declarative` vs `webapp`).
- **Deterministic lifecycle:** Every registration is scoped to `(server, workspace, principal, pluginId, generation)` with an idempotent `dispose()` that tears down frames, revokes media handles, dismisses prompts, and cancels in-flight subscriptions on unload, revoke, workspace switch, or sign-out.

---

### Decision 7 — Cross-Client Responsive & Mobile Parity Contract (`dewee-mobile-app`)

1. **Shared `HostContext` (proposal):** Every surface host (Desktop/Web and Mobile) passes:
   - `displayMode`: `"inline" | "sidebar" | "sheet" | "fullscreen"`
   - `viewportClass`: `"compact"` (`320–480px`) | `"medium"` (`600–1024px`) | `"expanded"` (`>1024px`)
   - `theme`: `"light" | "dark"` + semantic token alignment with `dewee-mobile-app/shared/tokens/dewee-tokens.json`
   - `locale`, `reducedMotion`, `fontScale` (advisory)
2. **Compact-first contract:** `contracts/dewee-client-ui.schema.json` requires every panel and widget `responsive.viewportClasses` to include `"compact"`. Because Desktop Right Sidebar (`340–420px`) shares the same `compact` width band as phones (`375–430px`), container-query-first (`@container`) webapps and declarative compositions adapt naturally between Desktop Right Sidebar and Mobile Bottom Sheet / Fullscreen.
3. **Mobile rendering split (preserving `dewee-mobile-app` `MD10`):**
   - **L1 & L2 (Declarative A2UI):** Rendered natively in SwiftUI / Jetpack Compose (`dewee-mobile-app#16`).
   - **L3 / MCP Apps (Webapp):** Rendered in isolated `WKWebView` (non-persistent `WKWebsiteDataStore`) / Android `WebView` (`dewee-mobile-app#6`) with `displayMode: "sheet" | "fullscreen"`, zero native IPC, zero secrets, and App Store policy gating (unreviewed agent-generated L3 code drafts stay desktop-only on iOS if restricted by Guideline 2.5.2; reviewed workspace/MCP apps follow `#6`).

---

## 3. Security Boundary & Non-Negotiable Invariants

- **Single authority:** Gateway authorizes every compile, install, instance registration, tool call, consent mint, publish, and revoke as `verified requester ∩ agent delegation ∩ resource ACL ∩ workspace policy ∩ manifest/install scope`, rechecked at side effect (including retry, resume, ack, and result).
- **No self-granting manifests or hints:** Neither `dewee-client-ui.json` permissions nor WebMCP `readOnlyHint` grants execution authority.
- **Inert `app_output`:** App/composition output posted to rooms uses the non-user `app` author kind, never triggers mentions/automations, and never mirrors to external channels as a human turn (`#169` §4.C, `#165` B3).
- **Trusted Lane-1 chrome:** Authentication, secret entry, consent/approval dialogs, and Emergency Stop always render outside any widget or sandboxed frame, with delayed confirm arming (`~500 ms`) and anti-spoofing rules (`#165` B8/S8).
- **Prototype-pollution & traversal defense:** JSON Pointers reject `__proto__`, `constructor`, and `prototype` in schema and again on Gateway/host after RFC 6901 `~` decoding; `ui://` and relative entry paths reject `..` and empty segments.
- **Kill switches win:** Every new surface ships dark behind central upstream `internal/featureflags` entries (proposals below) with system kill switches; a revoked package digest in the signed denylist halts live effects at the next recheck.

### Proposed Feature Flags (All Default Off / Ship Dark)

| Flag ID (proposal) | Scope | Parent | Kill Switch (proposal) | Controls |
| --- | --- | --- | --- | --- |
| `apps_lane3_composition` | `tenant` (capped by `system`) | — | `DEWEE_APPS_LANE3_KILL` | Declarative A2UI composition compile & render (Personal DM beta) |
| `apps_lane4_bridge` | `tenant` (capped by `system`) | — | `DEWEE_APPS_LANE4_KILL` | Bi-directional MCP Apps bridge (desktop engines passing `#158` only) |
| `apps_widget_library` | `tenant` (capped by `system`) | `apps_lane3_composition` | `DEWEE_APPS_LIBRARY_KILL` | Save personal / publish workspace reusable widgets & mini-apps |
| `apps_agent_widget_codegen` | `tenant` (capped by `system`) | `apps_lane4_bridge` | `DEWEE_APPS_CODEGEN_KILL` | Agent-generated L3 custom code widget Personal DM draft preview + Workspace save |
| `apps_webmcp_adapter` | `system` | `apps_lane4_bridge` | `DEWEE_WEBMCP_KILL` | `@dewee/app-sdk` WebMCP-compatible tool surface negotiation & telemetry |

---

## 4. Command-Parity & Cross-Surface Matrix

| Surface | Evidence / Contract (proposals marked explicitly) |
| --- | --- |
| **Gateway API/RPC** | Owns catalog/widget library CRUD, A2UI compile & effect engine (`dewee#3441`), lane-4 instance lease & tool relay (`dewee#3419`), L3 draft validation & Workspace signing/publish routes (proposal), and signed revocation denylist. Enforces tenant/workspace isolation, effective authority intersection, and `version_digest` pinning. |
| **`dewee` CLI** | Extends the existing `dewee plugins` surface from `dewee#3424` (`inspect`, `list`, `install`, `uninstall`) with proposed subcommands for UI overlays, widgets, publish, validate, and revoke (`-o text\|json\|yaml\|raw` via `internal/outputfmt`, dry-run permission diffs, destructive confirmation). Live interactive panel bridge/consent transport is **N/A** (interactive client session flow, same rationale as `#169` §14). |
| **MCP** | Workspace MCP tools (extending `internal/gateway/workspace_mcp_plugins.go` in `dewee#3424`, scoped to requester authority) for agents to list signed catalog widgets, compose/patch declarative surfaces, validate drafts, and save personal drafts. Untrusted webapp tools are **never** registered in the global backend MCP catalog (`dewee` ADR-036 invariant); agent control of open apps routes through Gateway-mediated `app_<install>__<tool>` (`#169` §4.B). |
| **CCP / RGD / ACP** | **CCP:** Workspace Widget/App Library management, pending Workspace L2/L3 publish review & signing queue, per-server third-party `ui://` switches, and redacted trace views. **RGD:** System feature-flag/kill-switch toggles and full metadata-only operational traces. **ACP:** Platform denylist / Community Store catalog review only (no workspace credential access). |
| **Dewee client (Web/PWA & Desktop)** | Unified `WidgetRegistry` + `SurfaceHost` in `packages/app-core`; L1/L2 declarative renderer on Web/PWA and all Desktop OSes (consuming `contracts/core-catalog/` from `#180`); L3/Lane-4 webapp renderer gated on `#158` engine isolation; explicit capability-aware unavailable/revoked/draft states and `textFallback`. |
| **Conversation** | User asks agent in current room → agent renders inline widget or composes/opens right-sidebar mini-app → sensitive effects/draft tool calls/publish hand off to Lane-1 trusted chrome → private outcome returns only to requester; shared rooms receive non-sensitive status only. Headless channels receive `textFallback` + safe "Open in Dewee" link. |
| **Docs** | This ADR, `contracts/dewee-client-ui.schema.json`, `contracts/dewee-client-ui.vectors.json`, `contracts/README.md`, `examples/extensions/{crm-composed,chart-studio}/`; follow-up updates to `docs/EXTENSIONS.md`, `docs/PRD.md`, `docs/MCP.md`, `screens/app-sdk/index.tsx`, and `dewee-web-v2` public docs once implemented and released. |
| **Traces** | Causal spans under parent run/tool span (proposals aligned with `#165` S11, `#169` §7, `dewee` ADR-036 §6): `composition.*`, `app_tool.*`, `app.draft_validate`, `app.publish`, `app.revoke`, recording only bounded redacted metadata (IDs, digests, risk class, decision, reason code, HMAC of args digest) — never raw secrets, PII, or full payloads. |

---

## 5. Cross-Repository Alignment (`dewee` & `dewee-mobile-app`)

| Repository | Existing Baseline Verified | Alignment / Follow-Up Required |
| --- | --- | --- |
| **`nextlevelbuilder/dewee`** | ADR-036 (`docs/adr/adr-036-bidirectional-webmcp.md`), `docs/webmcp-threat-model.md`, `internal/webmcp/`, PR `#3424` (`internal/agentplugins/`, `dewee plugins`, `agent_plugins` flag — first slice of `#3233`), `#3390` (signed mini-app entries), `#3419` (lane-4 bridge), `#3441` (lane-3 Gateway contract), `#3232` (MCP conformance), `#3234` (private attachments). | 1. Consume `contracts/dewee-client-ui.schema.json` (RE2-safe) inside `internal/agentplugins/` (`#3233` / PR `#3424`).<br>2. Add `apps_widget_library`, `apps_agent_widget_codegen`, and `apps_webmcp_adapter` to `internal/featureflags` (default off, kill-switched).<br>3. Extend `#3419` / `#3441` / `#3390` with **Workspace-internal L3 draft validation + deployment-key signing** and **reusable L2 widget library**.<br>4. Share `internal/webmcp` annotation/risk taxonomy (`T2` fail-closed) with `@dewee/app-sdk` bridge metadata handling. |
| **`nextlevelbuilder/dewee-desktop-app`** | PR `#133` (proxy + baseline bridge), PR `#134` (Windows scheme), `#165` (lane-3 QA), `#169` (bridge QA), PR `#173` (WebView2 egress spike, OPEN), PR `#180` (`contracts/core-catalog/` v1 schema & Ed25519 verification, OPEN), PR `#219` (Multimodal Live Workspace / ADR 0013, OPEN), issues `#120`, `#121`, `#151`, `#158`, `#175`, `#176`, `#177`. | 1. **Wave 0 (this ADR):** Land unified schema, vectors, and examples.<br>2. **Wave 1:** Build `WidgetRegistry` + `SurfaceHost`, update `screens/app-sdk` to reference `dewee-client-ui.schema.json`, complete `#176` (`#180`) & `#175`.<br>3. **Wave 2:** Close `#158`/`#173` on Windows + open macOS `WKWebView` & Linux `WebKitGTK` egress-parity spikes; implement `#151`/`#177` + `@dewee/app-sdk`.<br>4. **Wave 3:** Implement Personal DM L3 draft preview + Workspace Library save/publish + Community L2 gallery (`#117`). |
| **`nextlevelbuilder/dewee-mobile-app`** | `DECISIONS.md` (`MD10`), `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `shared/tokens/dewee-tokens.json`, PR `#17` (Multimodal Live Workspace docs, OPEN), `#6` (M4 MCP Forms/Apps), `#16` (Native A2UI catalog renderer). | 1. Pin `contracts/dewee-client-ui.schema.json`, `contracts/core-catalog/` (`#180`), and `HostContext` (`compact` + `sheet`/`fullscreen`) in mobile `contracts/` manifest.<br>2. Implement L1/L2 natively in SwiftUI/Compose (`#16`) — zero React reuse.<br>3. Implement reviewed L3/MCP Apps in isolated `WKWebView`/Android `WebView` (`#6`) with App Store Guideline 2.5.2 gating for unreviewed executable drafts. |

---

## 6. Migration, Compatibility, Rollback & Verification Gates

- **Migration from draft schemas:**
  - `contracts/extension-manifest.schema.json` and `examples/extensions/crm/` remain in place during Wave 0 for reference and are marked deprecated/superseded by `contracts/dewee-client-ui.schema.json`.
  - No breaking changes to existing live features (all mini-app runtime capabilities remain `gated` or `dark` on `dev`).
- **Rollback:** Every Wave 1–3 capability is independently flag-gated (`default: false`) with a system kill switch. Turning off a flag or flipping its kill switch immediately falls back to `textFallback` and refuses new effects/dispatches without code rollback.
- **Verification gates before leaving `dark`:**
  - **Wave 0 (this ADR):** JSON Schema 2020-12 syntax + RE2 compatibility verified against `contracts/dewee-client-ui.vectors.json` (valid & fail-closed invalid cases) and both example manifests; independent architecture review.
  - **Wave 1 (Lane 3 + Kernel):** Unit/integration tests for `WidgetRegistry`, `SurfaceHost`, `#165` B1–B10 & S1–S11 negative suites, staging Personal DM E2E, and `core-catalog-v1` golden fixtures shared with mobile.
  - **Wave 2 (Lane 4 + `@dewee/app-sdk`):** `#158` egress matrix + `#134` IPC escape probes passing per enabled desktop engine; `@dewee/app-sdk` conformance tests across MCP Apps bridge and Chrome 158 native WebMCP.
  - **Wave 3 (L2/L3 Save & Workspace Publish):** Draft-sandbox isolation tests (zero egress, no silent room reads, per-action confirmation), `B9` placeholder stripping, deployment-key signature/revocation tests, and independent security QA sign-off.
  - **Wave 4 (Mobile):** Physical iOS & Android conformance tests per `dewee-mobile-app/plans/EVIDENCE.md`.
