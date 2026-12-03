# ADR 0007: Governed cross-platform Computer Use

Status: owner-approved product direction (2026-11-29); D11. Provider and framework selection remain spikes; no implementation/release approval.

A collaborative background-first -> B explicit attended foreground -> C autonomous isolated desktop (not unattended personal machine). macOS/Windows/Linux from first Computer Use release, capability-based and physically verified. Separate supervised Rust broker, Dewee authority + local enforcement, typed provider-neutral protocol across local/isolated targets. Reuse Browser Relay and scoped files, semantic-first vision fallback. Adaptive hierarchical locks, serialized initial implementation, parallelism only after verified isolation, exclusive global input, human priority and independent offline stop. Configurable strict/session/adaptive governance (adaptive proposed default), deny overrides, no policy widening or self-approval. Preserve grants, revocation, no silent fallback and unknown outcome reconciliation.

Cua Driver preferred P0 candidate only; compare pinned native OS APIs and computer-use-rs/verified equivalent. DSH reference, not runtime. Reject generic shell/raw driver MCP, pixel-only primary automation, unconditional parallelism. Separate process is not sandboxing. C needs separate desktop VM/worker isolation and budget feasibility, not presumed DevBox capability.

Evidence: [Computer Use spec](../COMPUTER-USE.md); parent [#12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12), P0 #15, P1 #16/#17, P2 #18, P3 #19; upstream requests. Hard security, license, signing, target isolation and stop gates before dependency choice/release. Disable unsupported capabilities, no forced parity. [Evidence ledger](../../plans/EVIDENCE.md). Core MVP unchanged.
