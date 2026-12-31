# Per-server certificate pin and private-CA disclosure (#112)

> **Design only.** Nothing here is implemented. Every module, command, error code, file and setting name not already on `dev` is a **proposal**. #112 says this note merges before any code. The code follows in its own PRs (§12) and needs a security review.

Date: 2026-12-03 (Asia/Saigon). Client issue #112; design board 01, row A03. It builds on the managed preset (A07, #139), whose host reader is in #211.

## 1. Decision this note implements

Recorded on #112 on 2026-12-03 by the controller, in autonomous mode:

- **Untrusted private CA (disclosure).** When the operating system does not trust a server's certificate, the host shows the CA's subject, key hash and validity in a native window, so the person can compare them with what their administrator gave them. The window explains how to install the CA through the operating system or device management. Nothing ever asks the person to click through a browser warning.
- **"Trust this certificate for this server only" stays, as a narrowing pin.** D23 keeps this checkbox. Once the person confirms it, the server's chain must be trusted by the operating system **and** must also go through the pinned CA. A different CA is refused, even one the operating system trusts, for example an interception proxy. A CA change asks again (§6). When the server's capability is off, the person's narrowing is removed; an administrator's pin stays (decision 2).
- **The managed `ServerCertificatePin`** (#139) is the administrator-set form of the same pin.
- **The person never adds trust.** No certificate is added to any trust store, the host's or the operating system's.

Flagged for the owner: this keeps D23's checkbox but redefines it as narrowing, not added trust.

## 2. Why the person cannot add trust

Each point below was checked on `dev` at `d82bdff`:

1. A self-hosted issuer is the origin the person types (`auth/issuer.rs:78`, `"self-hosted" => Self::parse(origin)`). The authorize page (`auth/session.rs:817`), the token exchange and every relay call (`auth/api.rs:131`, `:200`, `:224`, `:248`, `:271`, `:316`) are built from that one origin, so they share one certificate chain.
2. The host's HTTP client already verifies with the operating system's verifier. The reqwest feature `rustls` (`Cargo.toml:27`) selects `rustls-platform-verifier` (reqwest 0.13.5, `async_impl/client.rs:759`), which works as follows on each system:
   - Windows: `CertGetCertificateChain`, which also reads the person's own Root store.
   - macOS: `SecTrust`, which honours keychain trust settings.
   - Linux: the system bundle, read through `rustls-native-certs`.
3. #112's browser-leg criterion stops sign-in unless the operating system trusts the authorize origin. By point 1 that origin is the server, and by point 2 the host's client already connects whenever the operating system trusts it.

So the browser-leg criterion can only pass when the host already trusts the server, and a trust the person adds could never take effect. The plan's risk row ("require an OS or MDM-installed CA") leads to the same place. A pin can therefore only **narrow** what the operating system trusts.

## 3. The pin

- **Form.** A pin is `sha256/` (one slash) plus the standard base64 of the SHA-256 of a CA certificate's whole DER `SubjectPublicKeyInfo`. It is not curl's `--pinnedpubkey` value: curl writes `sha256//` and pins the server's own key. A value starting `sha256//` is refused with a message saying so.
- **A set of 1 to 3 pins.** An origin carries 1 to 3 pins, and any one of them matching is enough. That lets a CA key be rotated: the new key's pin is added before the server changes, and the old one is removed after. #211's `ServerCertificatePin` takes the same set, written as one text value with the pins separated by `;`. Zero pins, more than 3, or a duplicate makes the value invalid.
  - rustls-webpki's `TrustAnchor.subject_public_key_info` leaves out the outer `SEQUENCE` header (rustls-pki-types `TrustAnchor`; webpki `spki_for_anchor` adds it back with `der::asn1_wrap`). Anything taken from an anchor must therefore be hashed through `spki_for_anchor`.
  - The recipe for a CA certificate, which the tests also use to fix the form: `openssl x509 -in ca.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64`.
- **Never the leaf.** A pin matches only a certificate that sits above the leaf on the verified path: an intermediate, or the anchor. A pin equal to the leaf's own key never matches (§10). A leaf renewal under the same CA therefore never asks again.
- **Scope.** A pin belongs to one https origin (scheme, host and port). It is never applied to another origin, to Dewee Cloud or to the updater, and it is never shared between servers.
  - **Amended 2026-12-31 (#519): the Computer Use relay socket.** §2 point 1 does not hold for it: the server's relay ticket names the socket, which may be on another origin. That socket is a connection the host makes for the server, so #112's invariant governs it: the server's pins apply to it. They can only refuse. A socket host under a CA outside the set is refused.
- **Why the key and not the certificate.** A CA re-issued with the same key keeps matching, while a new key does not.

## 4. Verifying a pinned origin

### 4.1 Every client to a pinned origin is pinned

`Api` holds two clients, both built from one `base()` builder (`api.rs:107-126`): redirects off, the app's user agent and a 10 s connect timeout.

| Client | Settings | Used for |
| --- | --- | --- |
| `http` | 30 s total timeout | Discovery probe, token exchange, revoke and every relay read and write |
| `stream_http` | 90 s read timeout, no total timeout | The chat stream (`api.rs:270`) |

These two are the only HTTP clients in the desktop host: no other `reqwest::Client` or `ClientBuilder` exists under `apps/desktop/src-tauri/src` on `dev`.

- **Pinned pair.** For each pinned origin, the host builds a pinned **pair**, `http` and `stream_http`, from the same `base()` with the same settings, plus `ClientBuilder::tls_backend_preconfigured(rustls::ClientConfig)` carrying the pinned verifier. Every request to that origin, the stream included, goes through that origin's pair.
- **Unpinned origins.** These keep the default pair unchanged.
- **One factory.** Proposal: one factory function in `auth/api.rs` builds every client, pinned or not, and holds a map from origin to pair that is rebuilt whenever the pins change. A test fails if `reqwest::Client::builder` or `ClientBuilder` appears anywhere else under `src/`, so a later client cannot skip the pin (§10).
- **No shared TLS state.** Each pinned origin gets a **fresh** `rustls::ClientConfig`, with its own session-resumption store, and its own `reqwest::Client`, with its own connection pool. A resumed TLS session skips certificate verification, so a session or connection set up without the pin must never be reused under it, or the reverse.

reqwest recognises a preconfigured config only when it is built with **the same `rustls` version reqwest uses**; otherwise the backend becomes "unknown" (`client.rs:2209`). The direct dependency is therefore `rustls = 0.23` with `default-features = false` and only the `aws_lc_rs` feature that reqwest's `rustls` feature already turns on, so no second crypto provider is compiled in.

### 4.2 The verifier (proposal: `auth/pinning.rs`)

`PinnedVerifier` wraps a base `ServerCertVerifier`. In the app the base is `rustls_platform_verifier::Verifier`; in tests it is rustls's `WebPkiServerVerifier` over a test root. Accepting a handshake takes two checks, and both must pass:

1. **The base verifier accepts the chain.** This is the operating system's decision, unchanged: trust, expiry, host name and revocation as the platform does them.
2. **The chain goes through the pinned key.** Two candidates:

| | A: a path to the pinned key among the certificates the server sends | B: A, then a second path build over the operating system's roots |
| --- | --- | --- |
| How | Among the presented intermediates, take each certificate whose SPKI hash equals a pin and use it as the only webpki trust anchor (`anchor_from_trusted_cert`). Then verify the leaf for the server name with `EndEntityCert::verify_for_usage` (rustls-webpki 0.103 returns the `VerifiedPath`) | When the server does not send the pinned CA (typically a root that signs the leaf directly), build the path again over the roots read with `rustls-native-certs`, and match the pin against the `VerifiedPath`'s anchor (`spki_for_anchor`) and intermediates |
| Covers | A pinned intermediate, or a pinned root the server sends | Also a pinned root the server does not send |
| New crates | `rustls-webpki` (already in the lockfile) | Also `rustls-native-certs` on Windows and macOS, which adds platform crates |
| Risk | Servers often do not send their root. A pin on a root that is not sent never matches, so **every connection to that server is refused**. With the managed `LockServer`, the device then has no server at all. Under A, an administrator must pin a CA the server sends (usually the issuing intermediate), and the managed policy's documentation must say so | The root set it reads can differ from the platform verifier's. A miss must fail closed (refuse), never fall back |

A certificate the server merely appends does not count. The pin must match a certificate on a path that webpki verified from the leaf, for this server name and at this time. That stops a server from adding the pinned CA beside an unrelated chain.

**Validity of the pinned CA.** webpki checks the validity of each certificate on the path (`verify_cert.rs:75` and `:391`), but a trust anchor carries no validity, so a pinned CA used as the anchor is not time-checked there. The base verifier cannot be relied on for this either: on Windows and macOS the platform builds its own chain, and it may use a renewed copy of the CA from its store, or one fetched through AIA, instead of the certificate the server sent. The pin check therefore checks validity itself:
- **Which certificate.** The presented certificate whose SPKI matched the pin, on the path webpki verified. The store keeps only hashes (§8), so this is the only copy with dates.
- **What.** Both `notBefore` and `notAfter`, read with the X.509 parser (§11). The check refuses before `notBefore` and after `notAfter`.
- **Which clock.** The `now` rustls passes to `verify_server_cert`, which is the device clock. The platform verifier hands that same `now` to the operating system (rustls-platform-verifier 0.7: `pTime` on Windows, `windows.rs:440`; `SecTrustSetVerifyDate` on macOS, `apple.rs:143`; webpki on Linux).
- **Skew.** None, which is the same rule those verifiers apply: the validity period is compared with `now` directly.

In tests, the same check gets a fixed `UnixTime`, so fixtures and the real check run the same code.

**Decided (decision 1):** ship A. The disclosure and confirmation windows show which certificates can be pinned. When the server sends no CA certificate, the checkbox explains that this server cannot be pinned yet. Add B only if real private-CA servers need it, as a separate reviewed change.

### 4.3 Mismatch

Suppose a pinned origin's chain is trusted by the operating system but does not go through the pin. The connection fails before any request is sent. Proposal: the host fails with a new `AuthFailure` code `certificate-changed`, and the native window in §6.3 opens.

### 4.4 The browser leg cannot be pinned

Sign-in opens the authorize page in the system browser (`session.rs:817`, opened at `:843`). The browser makes its own connection, which the host cannot pin. An interceptor that the operating system trusts could therefore serve its own login page there and capture what the person types. PKCE protects the code exchange, which the host makes on the pinned client, but not the page.

To narrow that gap, `SessionManager::begin` makes a **pinned preflight** before the browser opens. Proposal: a `GET` of the origin's discovery path on the pinned pair, with no credentials.
- If the pin does not match, sign-in stops with the mismatch state (`certificate-changed`, §6.3), and the browser does not open.
- If the preflight passes, the browser opens.

The browser's own connection is still outside the pin, and the docs say so plainly. The preflight shows only that the host saw the pinned CA a moment earlier; it does not bind what the browser later receives.

## 5. Policy and precedence

The pin is checked locally first, because the server cannot be read before a connection the pin accepts.

| Source | Effect |
| --- | --- |
| Build | The pin is compiled in only when the build allows it. Proposal: a Cargo feature, off until the security review passes. Without it there is no checkbox, no pin is applied, and disclosure still works (it adds no trust) |
| Managed `ServerCertificatePin` (#139) | An administrator's pin for the managed `ServerOrigin`. No prompt. The person cannot remove it; Settings shows "set by your organization". A mismatch has no "ask again": the window tells the person to contact their administrator |
| Managed `AllowUserCertificateTrust = false` | The person cannot add pins, and pins they added earlier are not applied. The reason: an organization that inspects TLS would see its own proxy refused by a pin the person set. The key keeps its name from #211, but here it means "the person may set a narrowing pin" (decision 3) |
| Server capability `tls_server_trust` (client id `tls-server-trust`, already in `packages/core/src/capabilities.ts` and `server-capabilities.ts`) | Read after sign-in. `off` removes the person's pin for that server, so the next connection is checked by the operating system alone. `off` does not lift an administrator's pin (decision 2) |

**Decision 2.** "The kill switch wins" would let the server lift an administrator's pin. That lets a server, or anyone who controls that server's capability read, lower a managed device's policy. (While the pin holds, an interception proxy cannot answer for the server, so it cannot fake `off` itself.) Decided: `off` removes only the person's pins; an administrator's pin stays until the managed policy changes.

## 6. Native windows

All three are native message dialogs from `tauri-plugin-dialog` (2.9, already a dependency, used from Rust only). The plugin cannot choose which button is the default: rfd 0.18 makes the first button the default on macOS (`backend/macos/utils/user_alert.rs:71`), and the plugin has no setting for it. The windows are therefore designed so that closing the window, or pressing Escape, is always the safe outcome, and so that no single window can undo a pin. The WebView can ask for the review window to open, but it cannot answer any of the windows. `blocking_show` must not run on the main thread (plugin `lib.rs:372`), so each window is shown from a blocking task off the main thread.

Every certificate field shown comes from an untrusted server. Each one is cut to 128 characters, and control, newline and bidirectional-override characters are removed, before it reaches a window or a log.

### 6.1 Disclosure (the operating system does not trust the server)

The discovery probe (`session.rs:756`) fails when the certificate is not trusted. To tell a TLS failure from other network failures, the host makes one more handshake to the origin with a **recording verifier**: it records the presented chain and then always rejects. The handshake therefore fails before any request bytes are sent, and a test proves that (§10).

`ServerView.private_ca` (already a field, always `false` today) becomes `true`. The sign-in panel (`screens/login/server-panel.tsx`) shows the status and a "Review certificate" action. The native window shows:
- the origin;
- for each CA certificate the server sent: its subject, SPKI hash and validity;
- the issuer name of the topmost certificate, when the CA itself was not sent.

It explains that the CA must be installed by the operating system or the organization's device management (#139), and it offers one button: Close.

### 6.2 Confirming a pin

The checkbox appears only for an origin the operating system trusts. When the person ticks it, the host connects with the operating system's verifier plus a recorder, which accepts only after the base verifier accepts. It then shows a confirmation window:
- the origin;
- the CA to pin: the topmost certificate on the verified path that the server sent;
- that CA's subject, SPKI hash and validity;
- the buttons "Pin this CA" and Cancel.

If the origin already has pins, the probe must also pass them (§4.2), not only the operating system's verifier. The window then offers only another CA on the path the existing pins accepted, for example the root above a pinned intermediate. A CA the existing pins refuse can never be added from this window; that case is a mismatch (§6.3). A person rotates to a new CA by removing the pin in Settings and pinning again (decision 4). An administrator expresses a rotation with the managed set (§3).

Only "Pin this CA" stores the pin. Closing the window or pressing Escape is Cancel. The platform may make "Pin this CA" the default button. That is acceptable, because a pin only narrows trust: the worst case of an unintended pin is a refused server, which the person can undo in Settings.

The first confirmation is **trust on first use**: if the network already intercepts at that moment, the person pins the interceptor. The window says to compare the hash with the one the administrator gave.

### 6.3 Pin mismatch

The window shows the origin, the pinned hash and the hash now presented, and it has one button: Close. The connection stays blocked. Decided (decision 4): the pin can be removed only in Settings, Server, as a separate, deliberate step, and pinning the new CA is a later confirmation (§6.2). That way, an interceptor that the operating system trusts cannot undo a pin from the window it causes, whichever button the platform makes the default. For an administrator's pin, the window says to contact the administrator, and Settings offers no Remove.

## 7. States

| State | Behaviour |
| --- | --- |
| Denied | The operating system does not trust the server. The disclosure window and panel status appear, nothing is sent, and the browser does not open. If policy forbids a person's pin, the checkbox is absent and the panel says it is set by the organization |
| Pending | A confirmation window is open. The probe handshake has completed, but no sign-in or relay request has been sent |
| Pinned | Every connection to the origin needs operating-system trust plus the pin. A leaf renewal under the pinned CA passes with no prompt |
| Mismatch | The connection fails closed before any request (§6.3) |
| Recovery | The person removes the pin in Settings, Server; the mismatch window only explains. Removing returns the server to operating-system trust and adds nothing beyond it |

## 8. Storage

- **File.** Proposal: the app data file `tls-pins.json`, next to the existing tombstones file (`auth_commands.rs`). Only the host writes it.
- **Entries.** At most 20 origins. Each holds the origin and its set of 1 to 3 pins. Each pin holds the SPKI hash, the CA subject (cleaned as in §6) and the time it was pinned. A person can add a pin to an origin that already has one only through §6.2, whose probe must pass the existing pins, so the set never gains a CA the current pins refuse. Removal works per pin or for the whole origin.
- **Tampering.** Editing the file can only remove pins, which returns the server to operating-system trust, or add one. An added pin either refuses connections to that server or, inside a set, accepts one more CA that the operating system already trusts. It can never add trust beyond the operating system's, so the file is not kept in the secure store.

An administrator's pins are never written to the file; they are read from the policy at each start. When both exist for an origin, the administrator's set is used and the person's is not applied.

## 9. Trace

There is one local log line per decision: pinned, removed, mismatch kept, mismatch removed, or capability off. It holds the origin and the SPKI hash, and never any key material or certificate body. No server trace exists for a local transport decision.

## 10. Tests (slice 1 and 2)

Fixtures are a test root, an intermediate and leaves made with `openssl` by a checked-in script. Verification takes a fixed `UnixTime`, so the fixtures do not age.

- Pin form: the `openssl` test vector.
- A wrong SPKI pin is refused, even though the base verifier accepts.
- A pinned CA that is expired, or not yet valid, is refused at the given `now`, even when the base verifier accepts.
- A pin equal to the leaf's own key never matches.
- In a set of pins, any one matching is accepted, and none matching is refused.
- Adding a pin to a pinned origin: refused when the probe's chain does not pass the existing pins, even when the operating system trusts it. Zero pins, four pins, a duplicate, and the `sha256//` form are each refused.
- A host-name mismatch under the pinned CA is refused.
- A leaf renewal under the same CA is accepted, with no prompt.
- A pinned CA appended beside an unrelated chain is refused.
- A leaf-only chain gives "cannot be pinned" (candidate A).
- The base verifier refusing wins over a matching pin.
- Every client to a pinned origin is pinned: a relay read **and the chat stream** to a pinned origin through an interceptor CA are both refused.
- Only the factory builds clients: a test fails if `reqwest::Client::builder` or `ClientBuilder` appears elsewhere under `src/`.
- A pinned origin's TLS session is not resumed from the default clients, and the reverse: each has its own `ClientConfig`.
- Other origins are unchanged: the default pair keeps its settings, and a pinned origin's pair is used only for that origin.
- The pinned preflight in `begin`: a mismatch stops sign-in with `certificate-changed`, and the browser does not open.
- The recording verifier rejects, and the fake server receives no request bytes.
- Untrusted text is cleaned (control, newline and bidi characters, and length).
- Precedence: an administrator's pin over the person's; `AllowUserCertificateTrust = false`; capability `off` removes the person's pin only.
- Mismatch: the window has no way to remove the pin, and closing it leaves the origin blocked. Removing the pin in Settings returns the origin to operating-system trust.
- An administrator's pin on a CA the server does not send refuses every connection (candidate A), and the message says the pin does not match any certificate the server sent.
- Revocation from Settings.
- The disclosure path never opens the browser.
- Mutation checks on each refusal branch.

End to end: a local server signed by a private CA, on each desktop system, with the CA installed by the operating system. #112 closes only with that run and the staging run of the capability read.

## 11. Dependencies and shared files

- **New direct dependencies, for the security review:**
  - `rustls` 0.23, as in §4.1;
  - `rustls-platform-verifier` 0.7, to wrap the base verifier;
  - `rustls-webpki` 0.103;
  - an X.509 parser for the subject and validity shown in the windows. Candidates are `x509-parser` and `x509-cert`; the review chooses. Nothing hand-parses ASN.1.

  Candidate B would also add `rustls-native-certs`.
- **Shared desktop files** (`Cargo.toml`, `Cargo.lock`, `lib.rs`, `build.rs`, `capabilities/default.json`): these have one owner at a time, per the plan's readiness rule. Slice 1 needs `Cargo.toml` and `Cargo.lock`; slice 2 needs the others for its commands.
- **#139:** slice 1 reads the managed pin through #211's `auth/managed.rs`.

## 12. Slices

1. **Host verifier, pin store and policy, with no UI.**
   - Files: `auth/pinning.rs`, the client map in `auth/api.rs`, the policy in `auth/session.rs`, and the dependencies.
   - Tests: the §10 tests that need no window.
2. **Windows and commands.**
   - The recording probe, the three native windows and the `certificate-changed` code.
   - Proposed commands: read the pin state, ask for review, ask to pin, remove a pin.
   - The panel's status and "Review certificate" action, in en/vi.
3. **Settings, Server.** The pin list and Remove, the capability-off removal, and the web explanation (the browser owns trust there, so web only explains).

## 13. #112's criteria under this decision

| Criterion | Under a narrowing pin |
| --- | --- |
| Invariant: per origin, CA or SPKI, never the leaf, never global | Kept (§3). "Applies to every connection for that server" holds for every connection the host makes: both clients, the chat stream included (§4.1). The system browser's connection is the exception, and it cannot be pinned (§4.4) |
| Browser leg: check with the operating-system verifier, stop if untrusted | Kept. It is now the disclosure path (§6.1), not a precondition for adding trust. For a pinned origin, a pinned preflight runs before the browser opens, and a mismatch stops sign-in (§4.4) |
| Trusted native UI | Kept (§6). The WebView requests and never answers |
| Policy: build, then managed, then capability; `off` removes the pin and the next connection fails closed | `off` removes the narrowing. The next connection is then checked by the operating system alone; it does not fail closed. An administrator's pin is not lifted (decision 2) |
| Pin mismatch fails closed and asks again | It fails closed. "Asks again" becomes: remove the pin in Settings, then pin again as a separate confirmation (decision 4) |
| Host only | Kept. Proposed modules are listed in §12 |
| Web/PWA explains, with no bypass | Kept |
| Tests | Rewritten in §10 |
| Wired, not fixtures | Kept. The capability read is wired to the server's route, and the run against a private-CA server is real |

## 14. Decisions

Decisions 1 to 4 were recorded on #112 by the controller on 2026-12-03. Decision 5 stays open for the owner.

1. **Decided:** candidate A only, for slice 1. The pin is matched only on a path to a CA the server sends (§4.2). B would be a separate, reviewed change if real servers need it.
2. **Decided:** capability `off` removes only the person's pins. An administrator's pin stays until the managed policy changes (§5).
3. **Decided:** `AllowUserCertificateTrust` governs whether the person may set a narrowing pin (§5).
4. **Decided:** on a pin mismatch, the window only explains. The pin is removed only in Settings, and re-pinning is a separate confirmation (§6.3).
5. **Open, for the owner:** keeping D23's checkbox as a narrowing pin rather than added trust (§1). Slice 1 does not depend on it.

The controller's ruling on the QA of this note (#112, 2026-12-03) adds the following:
- every client to a pinned origin is pinned, the chat stream included, and a test guards the factory (§4.1);
- the browser leg is stated as unpinned, with a pinned preflight before it (§4.4);
- the pinned CA's `notBefore` and `notAfter` are checked against the device clock, with no skew (§4.2);
- pins are a set of 1 to 3 (§3).

## 15. Parity

| Surface | Evidence |
| --- | --- |
| Gateway API/RPC | The server capability `tls_server_trust` and its kill switch only. The server grants no trust |
| CLI | N/A: desktop-local transport state (`dewee` has its own TLS flags) |
| MCP | N/A |
| CCP / RGD / ACP | The capability's tenant narrowing on the feature flags page, owned upstream |
| Dewee client | Desktop: sign-in panel status, the native windows, Settings, Server. Web/PWA: an explanation only |
| Conversation | N/A: transport trust is never set from chat |
| Docs | This note; `docs/DESKTOP-SIGN-IN.md` and `docs/SECURITY.md` when slice 1 lands |
| Traces | A local log line per decision (§9), with no key material |
