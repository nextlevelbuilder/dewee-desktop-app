# Dewee Desktop and Dewee Chat

**An open-source, agent-native collaboration app for Dewee: desktop, web and mobile PWA.**

Dewee client is designed to be the everyday collaboration surface for teams: chat, tasks, agent runs, approvals, knowledge, remote development environments and controlled Computer Use across Dewee Desktop (macOS, Windows, Linux) and Dewee Chat (chat.dewee.sh, including mobile PWA).

> Status: design / pre-alpha. This repository currently contains the product and engineering specifications, not a working application. API names, performance targets and integrations in the documents are proposals until implemented and tested.

## What we are building

- Human-to-human, human-to-agent and agent-to-agent collaboration in shared rooms and private conversations.
- First-time onboarding through Dewee SSO and native guided workspace setup, without prior Dewee knowledge.
- Native MCP host: interactive MCP Apps, durable Tasks, forms and version-negotiated protocol support.
- Portable Agent Plugins packaging with Claude and ChatGPT/Codex compatibility adapters.
- Federation-ready architecture for future explicit cross-workspace rooms, DMs and shared agents/resources.
- An actionable inbox for work, decisions and approvals, rather than another stream of unread messages.
- DevBox Workbench: a resizable right sidebar for remote terminal/TUI and structured coding-agent chat, with session-aware handoff and artifacts.
- Planned collaborative, delegated and isolated Computer Use, capability-based macOS/Windows/Linux, scoped resources and explicit consent/revocation through a separate broker.
- Plugin-first architecture: built-in modules and third-party declarative extensions share versioned contribution contracts.
- Simultaneous web/PWA and signed macOS, Windows and Linux desktop releases from the same application core; native iOS/iPadOS and Android develop in parallel in [dewee-mobile-app](https://github.com/nextlevelbuilder/dewee-mobile-app) with independent release gates. Hosted, dedicated and self-hosted connections.

This is a new project, not a fork. Dewee is the authoritative service for identity, authorization, orchestration and shared data. The client does not embed a second agent gateway.

## Start here

**Experience criteria (proposed for review):** [UX/AX standards](docs/UX-AX-STANDARDS.md) captures Telegram-inspired responsiveness, smart defaults, intuitive permissions, agent-native actions and measurable milestone acceptance.

**Execution priority:** [MVP roadmap](plans/MVP.md), [gap audit](docs/MVP-GAP-AUDIT.md) and [milestone evidence](plans/EVIDENCE.md). Track implementation in [Dewee client #1](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/1) and the upstream coordination epic.

| Document | Purpose |
| --- | --- |
| [Decision brief](DECISIONS.md) | Product and architecture choices; decisions still gated on evidence |
| [Onboarding](docs/ONBOARDING.md) | First-party SSO, create/join, guided setup and recovery |
| [Cross-workspace collaboration](docs/FEDERATION.md) | Shared rooms, DMs, grants, compliance and relay |
| [Native MCP](docs/MCP.md) | Modern protocol, Apps, Tasks, MRTR, forms and authorization |
| [Plugin compatibility](docs/PLUGIN-COMPATIBILITY.md) | Portable packages and vendor overlays |
| [Clarkcant research](docs/CLARKCANT-RESEARCH.md) | Widget host and conversation patterns |
| [Product requirements](docs/PRD.md) | Scope, user journeys, feature acceptance criteria |
| [Architecture](docs/ARCHITECTURE.md) | Boundaries, components, data ownership, repository layout |
| [API and data contracts](docs/CONTRACTS.md) | Proposed HTTP, events, schemas, auth and error handling |
| [Realtime and storage](docs/REALTIME.md) | Delivery, offline sync, queues, cache and media |
| [Infrastructure](docs/INFRASTRUCTURE.md) | Deployment profiles, sizing, SLOs, operations |
| [macOS signing](docs/MACOS-SIGNING.md) | Developer ID signing, notarization secrets, owner checklist |
| [Extension platform](docs/EXTENSIONS.md) | SDK, lifecycle, permissions, distribution and profiles |
| [DevBox Workbench](docs/DEVBOX.md) | Remote TUI, structured agent chat, sessions and compute isolation |
| [Computer Use](docs/COMPUTER-USE.md) | Device broker, grants, platform providers |
| [Security](docs/SECURITY.md) | Threat model, controls and release gates |
| [UX specification](docs/UX.md) | Screen flows, layouts and interaction states |
| [Implementation plan](plans/IMPLEMENTATION.md) | Dependency graph, work packages, phase gates |
| [Dewee integration](docs/DEWEE-INTEGRATION.md) | Upstream capabilities and required changes |
| [Research references](docs/REFERENCES.md) | Public technical sources and provenance |

## License

Apache-2.0. See [LICENSE](LICENSE). This applies to original Dewee client material in this repository; it does not relicense Dewee or any upstream projects. Contributions must have compatible rights and retain applicable notices.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Report vulnerabilities privately according to [SECURITY.md](SECURITY.md).

Planned independent capability program: [Multimodal Live Workspace](docs/MULTIMODAL-LIVE-WORKSPACE.md) · [Epic #212](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/212).
Post-MVP direction: [Adaptive Intelligence & Effortless UX](docs/ADAPTIVE-INTELLIGENCE.md). Planning, independent capability gates.
