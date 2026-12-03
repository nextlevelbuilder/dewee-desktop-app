# Security and privacy architecture

This is a design, not a certification or completed security audit.

## Trust boundaries

Trusted: Dewee identity and authorization, authoritative storage, verified native host, device broker policy/consent, approved worker controller and signed release pipeline. Untrusted: messages, markdown, files, links, AI outputs, extension packages, guest processes, remote web content, terminal bytes, plugin and device telemetry. Tenant and actor are derived from verified credentials, not text, IDs or model claims. Effective authority intersects requester, agent delegation, resource ACL, current server policy and device/OS grant.

| Threat | Mandatory control |
| --- | --- |
| Cross-tenant reads/writes | Scoped keys/FKs/queries, verified routing, negative tests; deny inaccessible IDs |
| Prompt injection / malicious plugin | Treat content as data; typed allowlisted actions, permission checks, declarative first, no generic proxy |
| Renderer compromise | Local bundled assets, strict CSP, minimal Tauri capabilities scoped to the main webview; no remote IPC; no token in JS |
| Token theft/replay | PKCE, system browser, secure OS key storage, short-lived audience-bound tickets, rotate/revoke, no plaintext fallback |
| Realtime ACL leak | Authorize subscribe, dispatch and replay, policy epochs and disconnect/refresh on revoke, no unrestricted history |
| Offline cache leak | Per-server/tenant/principal namespace; policy-controlled encryption/disable, purge on revoke/sign-out/switch; cannot recall copied bytes |
| Attachment attacks | Private staging, size/type/checksum, scan, sandbox transforms, scoped delivery, retention/deletion |
| DevBox host escape | Dedicated gVisor workers, no host socket/keys/paths, no fallback, resource quotas, network egress guard, generation fence |
| Credential mixing | One personal or org-service trust domain per box, safe auth flows, no raw shared transcript |
| Terminal escape sequences | xterm renderer isolation; block unapproved clipboard/links/control sequences; no raw output in logs |
| Device abuse | Explicit mode/resource/time grant, local consent, independent emergency stop, adaptive resource locks with exclusive global input, fail closed |
| Device concurrency / driver abuse | Verified isolation, queue reauthorization, stale target/generation fences, trusted private IPC, human priority; serialize or deny unknown isolation |
| Isolated desktop | Separate workload identity, guest/host isolation, quotas and stop; no personal/host fallback |
| Supply chain | Pin dependencies, reviewed artifacts, SBOM, signed installers/updater/extension manifests, rollback and revoke |
| Abuse/DoS | Edge and app limits, tenant fairness, bounded buffers/queues, agent chain budgets, independent control lane |

## Web/PWA boundary

Web BFF enforces same-origin secure HttpOnly sessions, CSRF/origin checks, scoped current authorization and no generic Gateway proxy, master token or persistent bearer/refresh secret in JS/storage. CSP and isolated MCP Apps origin/iframe, no privileged bridge. Service worker caches versioned public shell assets, not credentials, sensitive API history or attachments by default; scoped drafts only by policy, logout/revoke/account switch purges cached projections; offline approvals/device input denied. Push payloads minimal and privacy-safe; deep links reauthorize. Tabs share one browser session, so a page names the account it acts for. The BFF refuses a state-changing request or relay read naming another account (`409 account_changed`) and a state-changing request naming none, which comes from a page older than this rule (`409 client_outdated`, reload to continue). Both are refused before any token refresh or upstream call. Answers that carry what the upstream answered, errors included, name their account; the BFF's own fixed answers (validation, refusals, an ended session, an unreachable or unrefreshable upstream) carry no account data. A page learns of a change from its next request, and an idle page also from a session read when another tab announces a sign-out, or when it is shown or focused (at most once per few seconds, since session reads share a per-address limit). It treats the change as the end of that account's session on the device: it stops sending, aborts open answer streams, discards answers for the other account, replaces the whole app with one notice (focused heading) offering to continue as the account now signed in, and discards the previous account's shown identity, workspace list, server data and unsent or unsettled messages. An outdated page reloads through the PWA update path, past the cached app shell. Nothing is carried into the other account (details: [web Worker](../apps/web-worker/README.md)). Test session fixation, CSRF, XSS, cross-tab account switch, cache/push leak, revoke/reconnect, service-worker update/rollback and supported mobile browsers alongside native IPC and signing gates.

## Unsent work on this device

Unsent messages and drafts are kept in memory only, under a key built from the verified identity (server, account, user, workspace). They are hidden through an expiry or revocation and come back only for the same identity. They are discarded only when that account is signed out on purpose.

- **Another window of the app.** Its sign-out reaches this window as a message that carries only a digest of the account. The message is a claim, not proof. This window discards only after its own sign-in adapter shows that the account is no longer stored on the device. The adapter must report the sign-out within 60 seconds (`SignInAdapter.subscribe` and `listAccounts`). After that the claim lapses, and the data stays hidden until the account signs out in this window.
  - On the web, every tab shares one session cookie, and the adapter lists only the active account. So when this tab's session ends after it heard a claim for the same account, that counts as the sign-out: the cookie it used is the one the other tab's sign-out cleared. The other order counts too: when a claim for the same account arrives after this tab's session has already ended, the work is discarded at once, with no time bound, because the adapter then lists no account and the claim is an explicit sign-out. A session that ends with no claim heard, before or after, is an expiry, and the work is kept.
  - Desktop runs a single window, so no claim from another window reaches it.
- **Closing and quitting.** Closing or reloading asks first when unsent work would be lost. On desktop, the window-close prompt also covers Cmd+Q and the app menu's Quit on macOS, which close the main window instead of ending the app at once.
- **When the operating system ends the app.** The macOS Dock's Quit and logging out, restarting or shutting down on macOS, and logging off or shutting down on Windows, ask the app to end, and the app must answer at once. The WebView reports to the host each time its unsent work changes (`report_unsent`, a short sentence in the app's language or nothing). With nothing reported the app ends. With unsent work it refuses and shows the same window-close prompt; the logout or shutdown is not resumed and must be started again. Windows shows the reported sentence on its "preventing shutdown" screen, where the user can still shut down anyway. A page load clears the report, so a reloaded page never holds a logout back. Each page first asks the host for an id (`open_page`); ids only grow, and the host takes reports only from the newest page, numbered within it, so a late report from an earlier page is ignored. A report the host refuses (an empty, overlong or multi-line sentence) still counts as unsent work, with a fixed sentence. Details: `apps/desktop/src-tauri/src/end_session.rs`.
- **Linux (#222).** Linux does not ask the app before a logout, so while unsent work is reported the app asks the desktop over D-Bus to inhibit logouts, with the same sentence: GNOME's session manager, else Xfce's, else the desktop portal's Inhibit (KDE and other portal desktops). The inhibit names the app by its installed desktop file (the bundle installs `Dewee.desktop`, or `Dewee Beta.desktop` for beta), which is how GNOME finds it. GNOME then shows its log-out, restart or shut-down screen listing Dewee and its sentence, and counts down 60 seconds: the user can cancel and save the work, but if nobody answers, or the user goes ahead, the session ends and the unsent work is lost. The WebView's own prompt does not show. The inhibit is released when nothing is unsent and on a page load; a release that fails is tried again and then the app's bus connection is dropped, which ends every inhibit on it, as an exit or crash does. Checked on CI against GNOME 42 (a headless GNOME Shell and gnome-session, with the installed .deb: `tests/e2e/desktop-linux-logout/`); Xfce and the portal are asked the same way but not checked. Not covered: desktops with none of the three, and ending the session without the session manager (for example `systemctl poweroff` or `loginctl terminate-session`), where unsent work is lost.

## Native onboarding and federation boundaries

SSO token audience isolation is preserved: first-party native login requires separate scoped session issuance, validated redirect and linked revocation. No browser cookie scraping. See [ONBOARDING.md](ONBOARDING.md). Federation does not grant tenant membership; require verified issuer/workspace/actor, bilateral relationship and resource-owner policy at each share/send/read/execute, deny conflicts and unknown policy, audit both sides. On partition fail closed for new effects; cannot recall delivered copies. See [FEDERATION.md](FEDERATION.md).

## MCP and plugin trust

Treat server-supplied UI, annotations, resources, schemas, skills and package code as untrusted. Native Apps iframe cannot access privileged IPC, tokens or local files; every bridge action reauthorizes and is scoped to the server/instance. External forms and Tasks bind current requester and invocation; never equate elicitation with blanket privileged approval. Portable manifests grant no rights; no implicit credential export or hook execution. See [MCP](MCP.md) and [plugin compatibility](PLUGIN-COMPATIBILITY.md).

## Authorization and observability

Authorize at side effect, including retries, queued jobs and reconnect; never replace policy with UI checks or a system prompt. Current membership AND underlying resource ACL required for artifacts and search snippets. Native grant cannot be self-approved by agent. Strict/session/adaptive governance under mandatory deny-overrides policy by workspace, agent, app/resource, device, action and risk; unknown effect requires approval or deny. No unattended personal desktop. Use typed confirmation/approval for risky actions; bind exact parameters, revision, target and expiry. Recheck after human decision. Redact secrets, command contents, private outputs and model internals. Trace attempts (allowed/blocked/error/cancel/retry), correlation and reason, not merely success. Add trace/CLI/MCP/RGD/CCP parity as appropriate. Privileged feature flags default off, tenant can only narrow operator allow. Provide a real kill path even when AI or queue is down.

## Release checklist

- Contract fuzz and negative tenant tests, room revoke during replay, stale tickets, offline cache switch, CSRF/redirect, SSRF/path traversal, upload abuse.
- Plugin package corruption, signature failure, permission escalation, dependency cycle, stale callbacks, failed activation rollback; sandbox escapes for later executable tier.
- DevBox gVisor isolation and network checks, host credential absence, process termination, generation race, multi-session credential separation, terminal flood.
- Device app/window scope, adaptive concurrency and conflicts, explicit foreground handoff, revocation, duplicate/unknown effects, offline stop, IPC and screen privacy; physical macOS/Windows/Linux tests. Separate isolated desktop host/tenant and budget gates.
- Dependency scan and license review, signed build provenance and updater failure/rollback, production readiness and incident runbooks.
- Restore rehearsal, documented RPO/RTO, fault/load evidence. Any critical/high unmitigated security finding blocks release.

## Responsible disclosure

Please use GitHub's private vulnerability reporting if enabled on this repository. If it is unavailable, open a minimal issue requesting a private maintainer contact, without exploit details, private data or credentials. Maintainers should enable private vulnerability reporting before the first executable release. No public disclosure of live exploit details until coordinated remediation. The repository does not currently publish production credentials, deployment topology details or security test results about actual customer systems.
