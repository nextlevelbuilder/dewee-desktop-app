# Chart Studio Example (L3 Zero-Egress Webapp — ADR 0014)

Design fixture demonstrating an **L3 Zero-Egress Sandboxed Webapp Mini-app** (`runtime.mode: "webapp"`, `runtime.egressTier: "none"`, `webmcpCompat: true`) packaged under Agent Plugins 1.0.0 (`plugin.json`) with the canonical Dewee client UI overlay (`dewee-client-ui.json`, validated against `contracts/dewee-client-ui.schema.json`).

- **Runtime:** Isolated MCP Apps (`2026-01-26`) sandbox proxy with `@dewee/app-sdk` WebMCP-compatible `registerTool` API bridged over JSON-RPC.
- **Beta scope (ADR 0014):** Eligible for Personal DM draft preview (badged `Draft · Unreviewed`, per-action confirmation) and Workspace-internal save/publish after static/schema validation and Workspace Admin signing (`reviewScope: workspace`).
- **Security:** `annotations.readOnlyHint` is advisory only and never bypasses Gateway approval; `egressTier: "none"` forces all data access through manifest-declared Gateway MCP tools (`analytics.query_metrics`).
