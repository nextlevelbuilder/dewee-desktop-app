# Computer Use core crates

Status: **dark.** Merged under the [goal and provider decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361) and its [follow-up](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434972413): nothing in a release build links, runs or switches these crates on. See [Computer Use](../docs/COMPUTER-USE.md), [ADR 0007](../docs/adr/0007-device-broker.md) and phase 02 of the [Computer Use plan](../plans/261203-1410-computer-use/phase-02-p1-foundation.md) (#16).

These crates hold the parts of the Device Broker design that do not depend on the P0 driver choice. They contain no driver, no provider and nothing that observes or controls a desktop, and the desktop host does not link them. The wire shapes follow the upstream Dewee Computer Use device contract, version 1. `protocol/fixtures/v1/` is a pinned copy of its fixtures, and CI checks this crate against them (see [the fixtures README](protocol/fixtures/README.md)).

| Crate | Holds |
| --- | --- |
| `protocol` (`dewee-device-protocol`) | Versioned command envelope, ACK / result / `outcome_unknown` messages, the output check a result must pass for the action it answers (`truncated` only on lists and clipboard reads, clipboard text at most 16,384 characters), stable failure codes, a strict JSON reader that refuses the array form of any struct at any depth, `ParsedCommand`, which only the command parser makes and nothing can change, `OutgoingMessage`, the only way to encode a device message (an ACK, a result or `outcome_unknown`), built only from the `ParsedCommand` it answers, whose success constructor cuts a clipboard read or a list to fit one message (marking it `truncated`) and checks every result against its action's output rules and the Gateway's parser, and the receipt ledger that refuses to replay an uncertain command |
| `device-broker` (`dewee-device-broker`) | Grants bound to tenant, principal, device, agent, session, mode, resource, actions, expiry, policy epoch and lease generation; generation fencing, revocation, and the recheck immediately before a side effect; strict, session and adaptive governance across workspace, agent, device, resource, action and risk, with deny overriding, no widening and no self-approval; approvals used once per command; a `PolicyPass` naming the exact request it allowed; device, session, agent and resource stop lanes held by the store that stop dispatch offline and without a lock; consents minted only through the store's one consent window, with random ids, a 5-minute life and a bounded count, each bound to the agent, session, resource, mode, actions and longest lifetime the person agreed to; a consent reopens, in place, a session, agent or resource lane whose latest stop came before it, for one grant no broader than the consent, revoking every grant from before the stop (the device lane is never reopened); the installation's single control slot |
| `desktop-control` (`dewee-desktop-control`) | The contract's action table (16 actions, bounded arguments, key names and their per-OS modifier mapping, risk floor), the full command parse with the contract's refusal codes, the grant request the device sends after native consent (with its `consent_id`), the capture coordinate registry that maps capture pixels to OS points and refuses stale captures and captures of another resource, the provider trait with its contract failure codes, the control session that runs a command through the stop lanes, enablement, one control command in flight (`busy`), policy over the digest of its args, takeover, preflight, and at the effect the stop lanes again, the approval digest, the grant recheck and target resolution; and a focus constraint from the command's resource and target (its exact window, else its app, else the whole computer) that the provider checks before every key event, typed chunk and pointer event, refusing input that would land in another window or app. The `fake` feature adds an in-memory provider; no OS provider is included |

`protocol` and `device-broker` treat actions and resources as opaque validated names; `desktop-control` holds the action table and checks it against the same fixtures.

## Checks

CI (`crates` and `crates-msrv` in `.github/workflows/ci.yml`) runs `cargo fmt --check` on Linux and clippy and tests on Linux, macOS and Windows with stable Rust whenever `crates/` or a workflow changes, and builds and tests the workspace with its declared `rust-version` (1.80). Locally:

```sh
cd crates
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
