# CRM Composed Example (L2 Declarative — ADR 0014)

Design fixture demonstrating an **L2 Declarative Composed Mini-app + Reusable Inline Widget** packaged under Agent Plugins 1.0.0 (`plugin.json`) with the canonical Dewee client UI overlay (`dewee-client-ui.json`, validated against `contracts/dewee-client-ui.schema.json`).

- **Runtime:** `declarative` (A2UI 1.0 + signed `dewee:core-catalog-v1`), `egressTier: "none"` — renders natively on Web/PWA, Desktop, and Mobile (`dewee-mobile-app#16`) with zero executable code.
- **Surfaces:** Right sidebar (`compact` + `medium`), reusable inline chat widget (`com.example.crm-composed.deal-card`), room pin, and `/deals` command.
- **Authority:** Schema validity grants zero permissions; the Gateway enforces effective authority, `B9` template placeholder stripping on Workspace publish, and deployment-key signing.
