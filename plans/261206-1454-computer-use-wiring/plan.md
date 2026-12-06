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

Status: W1 merged (#310), W4 merged (#309) and W2 merged (#313: module `relay` in `dewee-device-host`, which also takes `ws://` to the loopback). W3 (host module `apps/desktop/src-tauri/src/computer_use`, Settings section and stop bar) in review in #312.

W3 notes, checked against the upstream client API and ADR-039, and recorded as decisions on #12:
- The server switch is the top-level `computer_use: {state}` of the capability read, beside `features`; the wording `computer.state` above is corrected to `computer_use.state`. It does not depend on the sign-in's scopes.
- Enrolment answers `{device: {id, ...}, created}` with no socket URL. Only the relay key (ticket) may carry `ws_url`, which the Gateway builds from its Gateway public URL.
- Decided: the host derives no socket. A ticket without `ws_url` leaves the device not connected (the Gateway has no public URL). The host and the broker take `wss://`, and `ws://` only to `localhost`, `127.0.0.1` or `::1`. An address the broker refuses anyway stops Computer Use for good until the person tries again.
- No unenrol route exists yet; a device stays enrolled until it is removed on the server. An upstream issue tracks the route.
- The desktop sign-in asks for `workspaces chat computer`. The upstream OAuth scope flags grant `computer` only while the workspace has Computer Use on and drop it otherwise; the enrol and relay-key routes require it and answer 403 `scope_required` without it. A refresh sends no scope and keeps the original grant, so a sign-in made without it shows "sign in again to use Computer Use" and nothing else changes.
- The host reads the switch again every 30 seconds while a workspace is open. One failed read changes nothing; after 4 in a row (about 2 minutes) the broker stops until a read confirms the switch is on.

## IPC contract (host to broker, set by W1)

Each line is one JSON object with a `type` field, at most 64 KiB. Unknown types, unknown or repeated members and over-long lines are refused with an `error`, and the broker then ends.

Host to broker:
- `hello {build, platform, data_dir, server_switch_on, device_opt_in}`: first and once. `build` also names the secure-store service holding this build's install key; `platform` is `macos` or `linux` and must be the broker's own; `data_dir` is an absolute directory for the grant journal; in a build without the `staging-build` feature (a beta against a non-production issuer; off by default), or with either switch off, the broker answers `error` `capability_off` and ends before it opens the journal, starts the provider or registers the stop hotkey, and sends no `ready`. The platform check comes first: on an unsupported platform such as Windows the answer is `unsupported_platform` even without the feature, since both refuse everything and that reason is the more precise one
- `public_key {}`
- `connect {ws_url, relay_key, device_id}`: `ws_url` is `wss://`, or `ws://` only to a loopback host (`localhost`, `127.0.0.1` or `[::1]`, compared exactly after parsing; no user info) for a self-hosted Gateway in development. A later `connect` replaces the running relay (the relay key rotates at least every 10 minutes)
- `consent {request_id, answer: "allow"|"deny", lifetime_s?}`: `lifetime_s` from 60 to 3600 (control) or 28800 (observe), default 3600
- `stop {scope: "all"}`
- `resume {}`
- `shutdown {}`

Broker to host:
- `ready {broker_version, actions[]}`
- `public_key {key: "ed25519:..."}`
- `state {relay: "connecting"|"attached"|"offline", stopped, paused, active_grant?}`: `paused` is a takeover pause that `resume` clears; `active_grant` is `{grant_id, agent_id, mode, resource, actions, expires_at_ms}`. After `stop`, `resume` opens the grant store afresh: no grant from before the stop runs again, only new consent
- `consent_request {request_id, agent_name, reason?, mode, resource, actions[]}`
- `activity {command_id, action, at_ms}`
- `need_ticket {}`: the Gateway refused the relay key (expired, revoked or replaced) at `connect`, during the attach or on a heartbeat. The relay then stops until the next `connect`, which waits on the same backoff (1 s doubling to 30 s, with jitter) before it tries the new key; only a successful attach resets that backoff, so keys the Gateway keeps refusing are never tried in a tight loop. A socket that only closed is opened again with the same key after a bounded backoff (1 s doubling to 30 s), reported as `state{relay: offline}` and then `connecting`; if the key expired meanwhile, that attempt ends in `need_ticket`
- `grant_failed {request_id?, code}`: something the person approved did not take effect, and no command runs under it. `code` is `grant_not_created` (with the `request_id` of the consent request the person allowed): the Gateway refused `computer.grant.create`, answered it with a grant that does not match the consent, or the grant store refused the grant it created, or the socket the create was sent on ended before the Gateway answered (one `grant_failed` for each create still waiting; the create is not sent again, so the person is asked again only if the agent asks again); the host tells the person and can offer to ask again. `request_id` is present in every one of these cases: the broker keeps it until the create has a result, however many approvals are waiting. It is left out only when the Gateway answers more than 10 minutes after the person allowed (twice the consent's lifetime) on a socket that stayed attached all that time, and the host then shows the same message without naming the request. Or `lease_behind` (no `request_id`): the Gateway reported a lease generation lower than the device's own, which the store refused, so grants at the Gateway's generation do not run; the host tells the person that Computer Use access needs approving again. The host keeps the text; the broker never forwards Gateway text.
- `error {code, message}`: `code` is one of `malformed`, `unknown_type`, `line_too_long`, `unexpected`, `unsupported_platform`, `capability_off`, `state_unavailable`, `provider_unavailable`, `secure_store`, `unknown_request`, `consent_failed`, `stopped`; `message` is fixed text

Secrets (`relay_key`) are never logged by either side.

## Done when

- **W1:** the broker binary reads and writes the contract above. It holds the install key in the OS secure store and runs `ControlSession` over the OS provider. Stop and resume go through the stop lane. Tests cover the contract and a command through a fake provider. CI is green.
- **W2:** the broker opens `/ws` and connects with the relay key. It then runs challenge and attach (Ed25519 over the attach message), heartbeats, and the command loop (ack, result, outcome_unknown), and it relays the grant request to the host and sends `computer.grant.create` after consent. Tests run against a fake Gateway socket. Lease generation (coordinator decision, replacing the earlier direction that the broker reports its generation): the Gateway owns the installation's lease generation, as the upstream contract has it (ADR-039, sections 3 and 5). The broker's store adopts it from the attach answer (`lease.generation`) and from every `computer.lease.fenced` and `computer.control.state` answer, and it only goes up: a lower one is refused and changes nothing. A grant or command at any other generation is refused as `stale_generation` (fail closed). The broker reports its local stop lane with `computer.control.state {device_id, state: running|paused|stopped, reason?}` on stop, takeover pause (`reason: taken_over`) and resume, and once after an attach when the Gateway's recorded state differs; a stop and a takeover fence the lease there.

  W2 contract notes:
  - The relay key is sent once, as `connect`'s `params.token`. The tenant and member come from the Gateway's answer to `connect` (`tenant_id`, `user_id`). An answer that names no member (a development Gateway without auth) is treated as a refused key: `need_ticket`.
  - A stop stays unreported until a `computer.control.state` answer or an attach shows the Gateway's lease as stopped, so a stop sent just before the socket ended is sent again after the next attach, ahead of the current state. It is not repeated on the same socket, since each applied stop fences the lease.
  - Gateway events that arrive before the attach answer (the Gateway registers the installation just before it answers) are kept, at most 32, and handled in arrival order once the attach succeeds, so each command meets the attached session and passes every check when it runs. Past the bound later ones are dropped; if the attach fails all are discarded. A dropped or discarded command is never acknowledged, so the Gateway ends it `device_offline` (not run).
  - Attach sends `platform`, `broker_version`, the provider's `actions` and its `displays` (`DesktopProvider::displays`, which raises no permission prompt), read when the relay starts and whenever its socket ends. Displays the Gateway would refuse are left out: past 16, a repeated id, no size, or a scale that is not above zero or is above 16. The field is always an array, `[]` when there are none. On Wayland only the screens the person shared count, so none before the first is shared. After attach, the broker compares the provider's display generation every second; when it changes, the link sends `computer.device.displays {device_id, displays}` with the latest list once the displays have stayed the same for 500 ms (at most 2 s after the first change), one update at a time and only on the attached socket. A list equal to the one the Gateway holds is not sent. An update the Gateway refuses as over its limit (`limit_reached`, 30 a minute with bursts of 10, sent as `RESOURCE_EXHAUSTED`) is sent again with the latest list after a backoff of 2 s doubling to 60 s; any other refusal waits for the next change. A change while no socket is attached is reported by the next attach, or by an update right after it when the list changed after the socket ended.
  - Heartbeat every 20 s (ADR-039, section 3). Three intervals with nothing from the Gateway end the socket.
  - The device checks policy as the Gateway decided it (ADR-039, section 5): a command runs only under a live consented grant whose actions include it, in a mode that covers it (observe never covers a control action), at the current policy epoch and lease generation, with a matching approval digest when it carries an approval. Risk never allows anything extra; the action table's local risk floor can only refuse.
  - A `computer.command.cancel` that arrives before its command starts answers it `failed: cancelled`, with no ACK.
  - Consent invariant (coordinator decision): while any consent request is pending, the broker refuses every input action with `busy`: `pointer.move`, `pointer.click`, `pointer.drag`, `pointer.scroll`, `keyboard.type`, `keyboard.key`, `apps.open`, `apps.focus` and `windows.focus`, the actions that press or move the person's input or change what has focus. So an agent can never answer the consent prompt by clicking or typing into it. Input runs again only after that consent has ended: allowed, denied, unanswered for 2 minutes (the Gateway's grant request lifetime), or dropped by a stop, which ends every pending request. Observations still run while a prompt is open. Required before Computer Use is turned on in staging.
  - A command at an old policy epoch is refused `policy_denied`, not `stale_policy_epoch` (coordinator decision): the session's policy pass names the connection's epoch and fails before the grant check. The difference is only the code in the trace: the Gateway retries neither code (only `busy` is retryable) and refuses an old epoch itself before it dispatches, so the device sees one only in a race.
  - An attach lists the grants that still authorize; every other held grant is revoked locally.
  - The responses to `computer.device.challenge`, `computer.device.attach`, `computer.grant.create` and `computer.control.state`, and the `computer.grant.revoked` and `computer.policy.epoch` events, are read with upstream's shapes. Their fixtures are pinned upstream but not yet in `crates/protocol/fixtures/v1`.
- **W3:** the host shows the opt-in in settings, starts and supervises the broker under decision 2, enrolls the device and fetches tickets, shows the native consent prompt and the stop control, and stops the broker when it should. UI and host tests pass. Required: when the broker never sends `ready`, Computer Use shows as unavailable and the rest of the app keeps working. That covers a missing binary, a binary the loader refuses, `provider_unavailable` (for example PipeWire below 1.0 on Linux), an early exit, macOS below 12.3, and `unsupported_platform`. A host test covers each case.
- **W4:** release builds include the sidecar on macOS and Linux. macOS has its usage strings and entitlements. The Linux packages depend on libpipewire and on libdbus, which the broker links dynamically for the Secret Service: the `.deb` Depends `libdbus-1-3`, the `.rpm` requires `dbus-libs`, and the release build installs `libdbus-1-dev`. The Linux sidecar is built on Ubuntu 24.04, and Computer Use on Linux needs PipeWire 1.0. The broker may still load on older systems, so it checks the PipeWire library and service versions at run time and answers `provider_unavailable` below 1.0. The docs and release notes state this, and #311 tracks Ubuntu 22.04. A beta build installs and starts on a Mac. The owner's test guide checks on the Mac that the stop hotkey (Control-Option-Command-Period) registers, that the control session runs off the main thread, and that the broker shows no Dock icon when it runs from inside the app bundle.

The owner's MacBook run on the beta is the physical evidence. The owner's test guide says that an unsigned beta may ask again for Screen Recording and Accessibility after each update (#297). Physical GNOME and KDE runs stay the open Linux release gate.
