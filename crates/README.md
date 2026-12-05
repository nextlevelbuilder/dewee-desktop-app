# Computer Use core crates (proposal)

Status: **proposal, dark.** Merged under the [2026-12-05 decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055) that driver-independent #16 code may land dark: nothing in a release build links, runs or switches it on, and it contains no driver. Desktop-control code still waits for the owner. See [Computer Use](../docs/COMPUTER-USE.md), [ADR 0007](../docs/adr/0007-device-broker.md) and phase 02 of the [Computer Use plan](../plans/261203-1410-computer-use/phase-02-p1-foundation.md) (#16).

These crates hold the parts of the Device Broker design that do not depend on the P0 driver choice. They contain no driver, no provider and nothing that observes or controls a desktop, and the desktop host does not link them. Every type and name is a proposal: the upstream Dewee protocol, grant and lease contracts are not written yet, and these shapes change to match them once they are.

| Crate | Holds |
| --- | --- |
| `protocol` (`dewee-device-protocol`) | Versioned command envelope, ACK / result / `outcome_unknown` messages, stable failure codes, and the receipt ledger that refuses to replay an uncertain command |
| `device-broker` (`dewee-device-broker`) | Grants bound to tenant, principal, device, agent, session, mode, resource, actions, expiry, policy epoch and lease generation; generation fencing, revocation, and the recheck immediately before a side effect; strict, session and adaptive governance across workspace, agent, device, resource, action and risk, with deny overriding, no widening and no self-approval; an offline, lock-free stop lane that prevents further dispatch |

The desktop action table (which actions exist and what their arguments are) is not here: it depends on which primitives P0 proves. Actions and resources are opaque validated names.

## Checks

CI (`crates` and `crates-msrv` in `.github/workflows/ci.yml`) runs these on Linux, macOS and Windows with stable Rust whenever `crates/` or a workflow changes, and builds and tests the workspace with its declared `rust-version` (1.80). Locally:

```sh
cd crates
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
