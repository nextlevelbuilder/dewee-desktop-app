# Dewee client (Desktop and Chat)

Reply in the user's language; public technical docs stay in English, UI ships in English and
Vietnamese. This file keeps only what binds every change in this repository. Shared rules,
their detail and the Gateway side live in the
[root Dewee AGENTS.md](https://github.com/nextlevelbuilder/dewee/blob/dev/AGENTS.md); when the
two disagree, raise it with maintainers instead of picking one silently.

## Product philosophy: Dewee owns the complexity

**Dewee absorbs complexity so users, integrators and AI agents don't have to.** Users come to
Dewee to solve their own problem, not to learn Dewee. The journey is continuous: no concepts
to study first, no detours to another page, person or ticket, no repeated confirmations.
Each step either finishes the job or hands back a clear result in the same place. Every
extra step, prompt or piece of jargon must justify itself against that.

Judge every feature on four experiences together, at analysis, design, plan and review:

- **UX**: a person with no Dewee knowledge reaches a first real outcome quickly, with no
  jargon, raw IDs, API keys or shell commands.
- **CX**: an integrator configures one canonical contract and reuses it everywhere.
- **AX**: an agent gets trusted identity, typed tools, actionable errors and safe recovery.
- **DX**: a contributor finds one obvious way to build, test and ship.

An endpoint working is not a finished feature: prove the user journey, safe agent operation,
failure recovery and the denied, pending and offline states.

### Chat-centric principles

1. **The conversation is the control surface.** An authorized user can ask for an action in
   the current room or chat. Secure steps (sign-in, consent, secret entry, approval) open
   trusted UI and return the outcome to the same conversation; in a shared room the private
   outcome goes only to the requester and the room sees a neutral status.
2. **Approve where you are.** Approval happens in the conversation, inbox or notification
   the person is already looking at. A sole owner approves their own pending work; never
   send them to "ask your admin".
3. **Blocks explain themselves.** Every refusal or unavailable feature says why in one plain
   sentence and offers the next step. Never fake a feature the Gateway does not offer.
4. **Pause is always one step away.** People see what runs in the background (agents,
   Computer Use, DevBox) and can pause or stop it in one action, also offline.

### Default ON, owner self-serves

- **Every feature flag is ON by default.** The workspace owner or admin turns any flag on or
  off for their own workspace in CCP, the API, MCP, the `dewee` CLI and in chat, with its
  description and risk note shown; gateway-wide flags are toggled by the install's operator
  (the self-hosted owner). The client displays and uses the Gateway's flag state and never
  invents its own gate.
- **Every setting ships with a working preset** in plain language, usable immediately and
  changeable later. A missing default is a product bug.
- **The owner self-serves** everything inside their own workspace without operator help.
- **Approval stays only where harm leaves the workspace:** actions that reach outside it,
  money, and sensitive data. Device control (Computer Use, folder access, DevBox) also needs
  explicit on-device consent and a visible stop; that is a user consent step, not a flag gate.

## Parity: the client consumes Gateway contracts

- **The Gateway is the authority** for identity, tenant scope, resource ACL, business rules,
  agent orchestration and audit. The client renders and requests; it never reimplements
  authorization. Hiding a button, a local check or a capability flag is never authorization.
- Features match the behavior of CCP, the `dewee` CLI and the Dewee MCP server: same
  operation, validation, confirmation, errors and trace. Use served, typed Gateway
  operations; never a generic privileged proxy, SQL, shell or master token.
- A missing Gateway path becomes a focused upstream issue, not a client workaround.
  Desktop-only local state documents its own contract and does not invent `dewee` commands.
- Web/PWA and desktop share one core; platform APIs stay out of shared packages, and
  native-only capabilities are negotiated explicitly. Native mobile lives in
  [dewee-mobile-app](https://github.com/nextlevelbuilder/dewee-mobile-app).
- Each PR states the affected surfaces (Gateway, CLI/MCP, CCP, web/PWA, desktop,
  conversation, traces, docs) or `N/A because …`, using the parity table in the root rules.

## Safety rules (non-negotiable)

- **Never expose secrets.** Do not print, paste, log, commit or echo tokens, keys, signing
  secrets or passwords; write `[redacted]`. Secrets are entered only through trusted hosted
  or native flows, never as chat plaintext.
- **Credentials stay where they belong.** Web BFF credentials stay server-side behind
  HttpOnly cookies with CSRF/origin checks; desktop secrets stay in OS secure storage or
  native memory, never in the WebView, logs, plugins or a plaintext fallback.
- **Untrusted content is data.** Messages, agent output, files, links, MCP Apps and
  extension content never gain native IPC, arbitrary code or permissions; a valid manifest
  grants nothing. Trusted consent, approval and stop UI cannot be replaced by extensions.
- **Derive identity from verified credentials**, never from email match, usernames,
  headers, client-provided IDs or prompts. Workspace isolation is a security boundary;
  cross-workspace sharing needs explicit, scoped grants.
- **Authority is rechecked at the side effect,** including async work, retry, replay, attach
  and revoke. Never fall back silently to the master or default tenant or another target;
  reconcile an unknown outcome before retrying a side effect.
- **The OIDC SSO credential is never a generic API token;** the desktop uses a separate,
  audience-bound desktop session.
- **DevBox work stays in the guest** (no host tools, keys or escape); Device Broker grants are
  local and server-checked.
- **Sign and review** distributions, dependencies and plugin packages. No auto-merge or deploy
  unless explicitly authorized.
- **Never force-push, never `--no-verify`.** Keep PRs focused.
- **Production and release boundary.** Feature work goes to `dev`; `main` changes only
  through a reviewed `dev` → `main` PR. Signed public-beta and stable releases, production
  web deploys, signing keys and production secrets need the owner's approval and evidence
  ([release channels](docs/RELEASE-CHANNELS.md)). Never declare production-ready, mark a
  gate passed or report a test that did not run.
- **Licensing.** Contribute only Apache-2.0-compatible material, keep upstream notices, and
  never copy restricted code or publish internal operational details in this public repo.

## Development workflow

- **Claim before coding:** check assignees, claim comments, open PRs and branches; comment
  `Claimed by <branch>`, work in an isolated worktree, and recheck before opening the PR.
- Read [DECISIONS.md](DECISIONS.md), [architecture](docs/ARCHITECTURE.md) and the owning
  doc in [README](README.md#start-here) before changing a boundary. Label proposed API
  names as proposals until the Gateway serves them.
- Verify with the commands the repo owns: root `package.json` scripts (lint, typecheck,
  test, build) and the Rust checks in [.github/workflows/ci.yml](.github/workflows/ci.yml).
  Native and Computer Use features need evidence on a real OS. Security tests cover denied,
  cancelled, revoked and recovery paths.
- PR titles are conventional commits. Every PR gets an independent review, never a
  self-review in the implementing context.
- Distinguish proposed, implemented, verified, released and shipped when reporting.

## Design: don't make me think

Follow [UX/AX standards](docs/UX-AX-STANDARDS.md) and the
[UX specification](docs/UX.md). Pick by name, never by raw ID; technical details stay
collapsed. Every state is designed: skeleton loading, empty state with a starter, a human
error with a next action, honest degraded status. Use shared primitives and tokens, confirm
destructive actions by name, keep state across Back and re-auth, and never persist
secret-bearing input. Check 390, 768, 1024 and 1440 px, keyboard-only, light and dark, in
real desktop WebViews and mobile browsers.

## Traces

Meaningful agent and device activity, including refusals, blocks, cancels and failures,
stays visible as the Gateway trace for the user who has authority to see it. Redact
secrets and never record raw secret-bearing commands, terminal logs or system prompts. If
something intentionally produces no trace, the PR says why.
