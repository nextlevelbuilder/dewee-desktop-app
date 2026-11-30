# ADR 0013: Computer Use staged modes

Status: proposed baseline; supersedes ADR 0007 scope; D11 revised. Owner product direction 2026-11-29 ([#12](https://github.com/nextlevelbuilder/emree/issues/12)); not implementation or release approval.

## Context
ADR 0007 limited v1 to attended control with one device-wide exclusive input lease. The owner selected a broader staged direction while keeping every 0007 safety requirement.

## Decision
- Modes in dependency order: **A collaborative** (background-first, scoped app/window, human keeps working) → **B delegated** (explicit attended foreground handoff and takeover) → **C autonomous** (agent-owned isolated desktop/VM, independent of the user's computer). Never unattended personal desktop.
- Adaptive concurrency: start serialized; parallelism only after proven window/resource and provider isolation. Resource-aware hierarchical locks, bounded fair conflict queues; foreground/clipboard/input stay exclusive where required; human priority, cancellation, generation fencing. No silent fallback or broader grant.
- macOS, Windows and Linux from the first Computer Use release, capability-based with physical OS/app/compositor evidence; no unverified parity claim.
- Configurable governance (strict / session / adaptive risk-based; adaptive proposed default) across workspace, agent, app/resource, device, action and risk. Deny overrides; operator cap; server and broker both check; explicit local/OS consent. Unknown effect or risk requires approval or deny. Enrollment grants nothing.
- Provider: Cua Driver is the preferred P0 candidate only, compared with native OS APIs and computer-use-rs; DSH is reference only. Semantic-first, scoped vision fallback; typed protocol, no raw driver MCP or generic shell/native bridge. Reuse Dewee connected Browser Relay; keep desktop and browser credentials separate.

## Consequences and gates
Default-off, post-core-MVP; does not block G1–G7, and C does not block A/B. P0 spike and go/no-go ([#15](https://github.com/nextlevelbuilder/emree/issues/15)) precede P1 foundation ([#16](https://github.com/nextlevelbuilder/emree/issues/16)), P1 collaborative ([#17](https://github.com/nextlevelbuilder/emree/issues/17)), P2 delegated ([#18](https://github.com/nextlevelbuilder/emree/issues/18)) and P3 autonomous ([#19](https://github.com/nextlevelbuilder/emree/issues/19), owner infra/cost gate). Required: negative authority/concurrency/fencing, privacy and stop tests on real hardware; local emergency stop p95 <=250 ms preventing further dispatch (no undo claim); ACK/result separate, outcome_unknown reconciles, no replay; independent security review before enablement. If a capability is unsafe or unsupported, disable it per platform.
