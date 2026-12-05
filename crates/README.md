# Computer Use core crates

Status: **dark.** Merged under the [goal and provider decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361) and its [follow-up](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434972413): nothing in a release build links, runs or switches these crates on. See [Computer Use](../docs/COMPUTER-USE.md), [ADR 0007](../docs/adr/0007-device-broker.md) and phase 02 of the [Computer Use plan](../plans/261203-1410-computer-use/phase-02-p1-foundation.md) (#16).

These crates hold the parts of the Device Broker design that do not depend on the P0 driver choice. They contain no driver, no provider and nothing that observes or controls a desktop, and the desktop host does not link them. The wire shapes follow the upstream Dewee Computer Use device contract, version 1. `protocol/fixtures/v1/` is a pinned copy of its fixtures, and CI checks this crate against them (see [the fixtures README](protocol/fixtures/README.md)).

| Crate | Holds |
| --- | --- |
| `protocol` (`dewee-device-protocol`) | Versioned command envelope, ACK / result / `outcome_unknown` messages, stable failure codes, and the receipt ledger that refuses to replay an uncertain command |
| `device-broker` (`dewee-device-broker`) | Grants bound to tenant, principal, device, agent, session, mode, resource, actions, expiry, policy epoch and lease generation; generation fencing, revocation, and the recheck immediately before a side effect; strict, session and adaptive governance across workspace, agent, device, resource, action and risk, with deny overriding, no widening and no self-approval; approvals used once per command; a `PolicyPass` naming the exact request it allowed; device, session and agent stop lanes held by the store that stop dispatch offline and without a lock |

The desktop action table (which actions exist and what their arguments are) is not in these crates; it lands separately with the provider-neutral action table. Here, actions and resources are opaque validated names.

## Checks

CI (`crates` and `crates-msrv` in `.github/workflows/ci.yml`) runs `cargo fmt --check` on Linux and clippy and tests on Linux, macOS and Windows with stable Rust whenever `crates/` or a workflow changes, and builds and tests the workspace with its declared `rust-version` (1.80). Locally:

```sh
cd crates
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
