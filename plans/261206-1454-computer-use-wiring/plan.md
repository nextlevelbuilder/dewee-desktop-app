---
title: "Computer Use: wire the providers into Dewee Desktop"
description: "A supervised broker process, the Gateway relay, the host's enrolment, consent and stop, and packaging, so Computer Use runs in a beta on macOS and Linux."
status: in-progress
priority: P1
tags: [computer-use, device-broker, wiring, adr-0007]
created: 2026-12-06
---

# Computer Use wiring (#12, #18)

Goal: in a beta build on macOS and Linux, an agent can use the person's computer through the Gateway. That happens only after the server turns Computer Use on, the person opts in on the device, and the person consents in a native prompt. The stop control works throughout.

## Decisions

1. **The broker is its own process.** `dewee-device-broker` is a sidecar binary built from `crates/`. The host supervises it and talks to it over its stdin and stdout, one JSON message per line. Nothing else can reach it. This follows [Computer Use](../../docs/COMPUTER-USE.md): a separate supervised least-privilege broker and private IPC over inherited pipes. The broker, not the host, holds the install key, the relay socket, the grant store and the provider.
2. **Off unless both switches are on.** The host starts the broker only while the workspace's capabilities report `computer.state = "on"` and the person has opted in on this device. The opt-in is off by default and kept per build. If either switch turns off, the host stops the broker.
3. **Consent and stop come before any input.** A grant exists only after the person answers the host's native consent prompt. The stop control (a button and a shortcut) is shown whenever the broker runs, and stop is enforced in the broker's stop lane, which works offline. With no consent window or stop lane, the broker refuses every command.
4. **The host keeps the sign-in.** The broker never sees the person's access token. The host enrolls the install public key and fetches the short-lived relay key (`ticket`), then hands the broker only the relay key, the socket URL and the device id.
5. **macOS and Linux first.** Windows builds do not include the sidecar.

## Parts and file ownership

| Part | Owns | Depends on | Can run with |
| --- | --- | --- | --- |
| W1 broker process | `crates/device-host/**` (new), `crates/Cargo.toml`, `crates/Cargo.lock`, `crates/README.md` | - | - |
| W2 Gateway relay | `crates/device-host/src/relay/**` (new module, registered in W1's `lib.rs` stub) | W1 merged | W3, W4 |
| W3 host integration | `apps/desktop/src-tauri/src/computer_use/**` (new), `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src-tauri/Cargo.toml` and lock, `apps/desktop/src-tauri/capabilities/**`, `apps/desktop/src/**`, `packages/app-core/src/features/computer-use/**`, `packages/core/src/server-capabilities.ts` | W1 merged (IPC contract) | W2, W4 |
| W4 packaging | `apps/desktop/src-tauri/tauri*.conf.json`, macOS `Info.plist` and entitlements (new), `.github/workflows/release.yml`, `.github/scripts/**` | W1 merged (binary name) | W2, W3 |

## IPC contract (host to broker, set by W1)

Each line is one JSON object with a `type` field. Unknown types are refused, and the broker ends on malformed input.

Host to broker:
- `hello {build, platform}`
- `public_key {}`
- `connect {ws_url, relay_key, device_id}`
- `consent {request_id, answer: "allow"|"deny", lifetime_s?}`
- `stop {scope: "all"}`
- `resume {}`
- `shutdown {}`

Broker to host:
- `ready {broker_version, actions[]}`
- `public_key {key: "ed25519:..."}`
- `state {relay: "connecting"|"attached"|"offline", stopped, active_grant?}`
- `consent_request {request_id, agent_name, reason?, mode, resource, actions[]}`
- `activity {command_id, action, at_ms}`
- `need_ticket {}` (relay key expired or socket closed)
- `error {code, message}`

Secrets (`relay_key`) are never logged by either side.

## Done when

- **W1:** the broker binary reads and writes the contract above. It holds the install key in the OS secure store and runs `ControlSession` over the OS provider. Stop and resume go through the stop lane. Tests cover the contract and a command through a fake provider. CI is green.
- **W2:** the broker opens `/ws` and connects with the relay key. It then runs challenge and attach (Ed25519 over the attach message), heartbeats, and the command loop (ack, result, outcome_unknown), and it relays the grant request to the host and sends `computer.grant.create` after consent. Tests run against a fake Gateway socket.
- **W3:** the host shows the opt-in in settings, starts and supervises the broker under decision 2, enrolls the device and fetches tickets, shows the native consent prompt and the stop control, and stops the broker when it should. UI and host tests pass.
- **W4:** release builds include the sidecar on macOS and Linux. macOS has its usage strings and entitlements. The Linux packages depend on libpipewire. A beta build installs and starts on a Mac.

The owner's MacBook run on the beta is the physical evidence. Physical GNOME and KDE runs stay the open Linux release gate.
