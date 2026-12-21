# Contract drafts

These JSON Schemas, wire documents, and golden vectors are versioned contract drafts shared across Dewee Gateway (`nextlevelbuilder/dewee`), Dewee Desktop/Web (`nextlevelbuilder/dewee-desktop-app`), and Dewee Mobile (`nextlevelbuilder/dewee-mobile-app`).

**Non-negotiable rule:** Validate manifests against the schema and separately enforce package signatures, digests, compatibility, unique namespaced contribution IDs, exact allowed paths, effective authority, and egress policy on the Gateway. **A schema-valid manifest grants zero permissions.**

## Contract inventory

| Path | Status | Purpose |
| --- | --- | --- |
| `dewee-client-ui.schema.json` | Proposal v1 ([ADR 0014](../docs/adr/0014-mini-app-dual-runtime-and-unified-manifest.md)) | Canonical unified Dewee client UI overlay (`extensions["sh.dewee.client"]` or `dewee-client-ui.json`) for Agent Plugins 1.0.0 packages — covers both Declarative (A2UI 1.0) and Sandboxed Webapp (MCP Apps + `@dewee/app-sdk` WebMCP-compatible) runtimes, reusable widgets, responsive `compact` contracts, and risk-tiered egress. RE2 and ECMA-262 regex compatible. |
| `dewee-client-ui.vectors.json` | Proposal v1 | Golden valid and fail-closed invalid conformance test vectors for `dewee-client-ui.schema.json`. |
| `app-view/` | Implemented baseline (`#133`, `#134`; egress gate `#158` open) | Shared MCP Apps (`io.modelcontextprotocol/ui`) sandbox proxy (`proxy.html`), CSP/origin test vectors (`vectors.json`), and wire protocol specification. |
| `chat-file/` | Proposal (`#391`; server route pending upstream) | Opening a file an agent linked in chat: the route, request and answer as the client uses them, and the agent file path vectors (`path-vectors.json`) that core, the web Worker and the desktop host all test against. |
| `extension-manifest.schema.json` | Superseded draft v1 | Original declarative-only draft superseded by `dewee-client-ui.schema.json` (ADR 0014). Retained during Wave 0 for reference alongside `examples/extensions/crm/`. |

Portable distribution follows Agent Plugins 1.0.0 schemas (`plugin.json` + `mcp.json` + `skills/`); `dewee-client-ui.schema.json` is the single host-specific UI contribution overlay, not a replacement for the portable package format. See [API/data contracts](../docs/CONTRACTS.md), [extension spec](../docs/EXTENSIONS.md), [MCP](../docs/MCP.md), and [plugin compatibility](../docs/PLUGIN-COMPATIBILITY.md).
