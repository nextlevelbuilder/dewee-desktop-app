# Dewee Chat web Worker

One Cloudflare Worker per environment serves the Dewee Chat web/PWA build (`apps/web/dist`) and
its server-side BFF under `/bff/*`. The BFF is the confidential first-party client
`dewee-chat-web` of the Dewee first-party client contract (tracked upstream, relay under
`/api/client/v1`). The contract is merged upstream; sign-in is switched on for staging
only, where it works once the upstream serves it there.

| Environment | Worker | Hostname | Deployed by |
| --- | --- | --- | --- |
| staging | `dewee-chat-web-staging` | `staging.chat.dewee.sh` | every beta release from `dev` (no demo data) |
| production | `dewee-chat-web` | `chat.dewee.sh` | stable releases from `main`, once the release is published |

The top level of `wrangler.jsonc` is for local `wrangler dev` only. Always deploy with `--env`.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /bff/session` | Whether sign-in is offered, the issuer it signs in to (`issuer`) and who runs it (`issuerKind`: `cloud` for an issuer on `dewee.sh` or a subdomain, else `self-hosted`; both null while sign-in is unavailable), the signed-in display identity, the console origin the server's check last named, at sign-in or after a token refresh (`session.consoleOrigin`, null when it named none; for links only), the CSRF token and the mini-app view origin (`appViewOrigin`, null while views are off). Never a token. `issuerKind` only chooses the sign-in copy; the Worker signs in to its configured issuer alone either way. |
| `GET /bff/auth/login?return_to=/path[&controls=1]` | Checks that the issuer can take the sign-in (see [Sign-in readiness](#sign-in-readiness)), then starts Authorization Code + PKCE (S256) with a fresh `state`, bound to this browser by a short-lived `__Host-dewee_login` cookie. `controls=1` also asks for the `workspace_controls` scope; the page sends it only when its signed-in capability read showed the server takes it, and it counts only when the server check knows workspace search. |
| `GET /bff/auth/callback` | The exact registered redirect URI. Checks the login cookie and `state`, exchanges the code with the client secret and opens a session. |
| `POST /bff/auth/logout` | Revokes the sign-in upstream, deletes the session and clears the cookies. |
| `GET /bff/api/me`, `GET /bff/api/workspaces[?fresh=1]` | Relay. A workspace list with no open workspace is reused for 45 seconds per session; `fresh=1` (explicit retry) reads the upstream again. |
| `GET /bff/api/workspaces/{id}/agents`, `GET …/capabilities`, `GET …/sessions?agent_key=&limit=&offset=` | Relay. `capabilities` takes no query; the app builds its capability map from it. A success page (non-empty, not JSON) from an older server becomes 404 `client_api_unavailable`; an empty success answer becomes 502 `upstream_invalid`. |
| `GET /bff/api/workspaces/{id}/sessions/{session_key}/status` | Relay: whether a run is in flight in that conversation and, when the server tells, how the last one ended (`last_run`), passed through unchanged. No query. The key is decoded, checked under the session-key rule every host applies (see `packages/core/src/session-key.ts`; the chat bodies take `session_key` under it too), and encoded again as one upstream path segment. The app reads it only while the capability read reports `chat.run_status` on. |
| `POST /bff/api/workspaces/{id}/chat/history`, `…/chat/stream` (SSE), `…/chat/abort` | Relay. |
| `GET /bff/api/workspaces/{id}/usage?from=&to=&group_by=&agent_id=`, `GET …/usage/quota`, `GET …/usage/caps` | Relay of the usage group, reads only. `usage` takes only those four keys, each at most once and non-empty: `from`/`to` a UTC date or RFC 3339 time (`^[0-9][0-9T:.+\-Z]{0,39}$`), `group_by` one of `agent`, `provider`, `model`, `channel`, `agent_id` `^[A-Za-z0-9-]{1,64}$`; the query is rebuilt before it is forwarded. `quota` and `caps` take no query. Caps are an owner-or-admin read; the upstream's 403 and its 404 `client_unavailable` (the group off) reach the app as sent. Sign-in asks for the `usage` scope, which the upstream grants only while the group is on. |
| `GET /bff/api/workspaces/{id}/computer/policy`, `PUT …/computer/policy` | Relay of the workspace Computer Use policy, for the workspace owner or an admin (the upstream checks it; the scope is `workspace_controls`). No query. A change needs the CSRF token like every write, is read up to 48 KiB and must hold only `preset`, `capabilities`, `add_rules` and `remove_rules`, with at least one of them; a rule may only `ask` or `deny` and may hold no unknown condition (`packages/core/src/computer-policy.ts`). A change that alters the policy ends every live Computer Use grant of the workspace, so it is sent once and never retried. |
| `GET /bff/api/workspaces/{id}/knowledge/documents?filter=&limit=&cursor=`, `GET …/knowledge/documents/{document_id}`, `GET …/knowledge/entities?query=&limit=` | Relay of the knowledge group, reads only: any other method on these paths answers 405, and every other knowledge path but the search (below) answers 404. Each key at most once and in the upstream's shape: `filter` empty, `shared`, `team` or `personal`; `limit` a whole number, 1 to 100 for documents and 1 to 500 for entities; `cursor` the upstream's opaque cursor (`^[A-Za-z0-9_-]{1,128}$`, never decoded); `query` at most 200 characters once trimmed. The query is rebuilt before it is forwarded. The document id is decoded once, must be a UUID, and is encoded again as one upstream path segment; the detail takes no query. The upstream's 403 (the document read rule, or the scope), its 404 `not_found` (a missing or hidden document) and `client_unavailable` (the group off) reach the app as sent. Sign-in asks for the `knowledge` scope, which the upstream grants only while the group is on. |
| `POST /bff/api/workspaces/{id}/knowledge/search` | Relay of the knowledge search, a read the upstream takes as a POST so the query stays out of URLs and logs. It is the only POST of the group; any other method answers 405, and a query string 400. The JSON body is read up to 8 KiB, the upstream's own cap (413 beyond it, 415 for anything but JSON), and must be exactly `{query, limit?}`: `query` a string with no lone surrogate that is not empty once trimmed (ECMAScript `trim`, which strips U+FEFF but not U+0085) and at most 500 code points after trimming, `limit` a whole number from 1 to 50 when sent (`null` is refused, not read as absent). Any other key or value answers 400 before a token is loaded. The body is built again (query trimmed, `limit` only when sent) and forwarded once; like every relay call, it is sent again only after the upstream's 401, under the refreshed token. The origin, account and CSRF checks of every POST apply. The rule is `packages/core/src/knowledge-search.ts`, which the desktop host applies in Rust. |
| `POST /bff/api/workspaces/{id}/search` | Relay of the workspace search across knowledge, tasks, team tasks and agents, a read the upstream takes as a POST. Any other method answers 405, and a query string 400. The JSON body is read up to 8 KiB (413 beyond it, 415 for anything but JSON) and must be exactly `{q, scopes?, limit?, cursor?}`: `q` normalized to NFC and trimmed, 2 to 200 code points with no lone surrogate; `scopes` a non-empty list of `knowledge`, `tasks`, `team_tasks` and `agents` with no repeat; `limit` 1 to 50; `cursor` a non-empty string of at most 512 characters, only with exactly one scope; `null` refused. Any other key or value answers 400 before a token is loaded. The body is built again (scopes in the upstream's order) and forwarded once; only the upstream's 401 sends it again, under the refreshed token. The origin, account and CSRF checks of every POST apply. Sign-in asks for the `search` scope only when the issuer's `/api/client/v1/meta` reports `supports.workspace_search`, because an upstream that does not know the scope refuses the whole sign-in. The rule is `packages/core/src/workspace-search.ts`, which the desktop host applies in Rust. |
| `GET /bff/api/workspaces/{id}/activity?from=&to=&outcome=&actor=&action=&cursor=&limit=`, `GET …/connectors`, `GET …/connectors/{connector_id}`, `GET …/installed?kind=` | Relay of the activity and connectors groups' reads: any other method on these paths answers 405, and every other path under them but the reconnect (below) answers 404. Each activity key at most once, non-empty and in the upstream's shape: `from`/`to` a UTC date or RFC 3339 time (at most 40 characters), `from` not after `to` at whole seconds; `outcome` `succeeded`, `failed`, `denied` or `unknown`; `actor` 1 to 128 characters with no control character and not only whitespace; `action` `^[A-Za-z0-9_.:-]{1,128}$`; `cursor` `^[A-Za-z0-9_-]{1,200}$` (never decoded); `limit` 1 to 100. The query is rebuilt before it is forwarded. The connector list and detail take no query; the connector id is decoded once, must be `mcp_<uuid>` or `channel_<uuid>`, and is encoded again as one upstream path segment. `installed` needs exactly one `kind`, `skill` or `package`. The upstream's 403 (a permission or the scope), 404 and `client_unavailable` (the group off) reach the app as sent. Sign-in asks for the `activity` and `connectors` scopes, which the upstream grants only while each group is on. |
| `POST /bff/api/workspaces/{id}/connectors/{connector_id}/reconnect` | Relay of the connector reconnect, the connectors group's only POST and a side effect: the upstream (a workspace owner or admin only) writes an audit row and answers a link to the Dewee console page where the MCP server is authorized again; it starts no OAuth flow and returns no token. Any other method answers 405, and a query string 400. The connector id is checked as for the read (decoded once, `mcp_<uuid>` or `channel_<uuid>`, never trimmed). The page's `Idempotency-Key` header is required and must be a UUID (the upstream takes any 1 to 128 printable characters; this relay takes only what the app sends), and it is the only header passed on. The JSON body is read up to 1 KiB, the upstream's cap (413 beyond it, 415 for anything but JSON), and must be exactly `{}`; `{}` is what is forwarded. Every refusal comes before a token is loaded. It is sent once: only the upstream's 401 sends it again, under the refreshed token and the same key. A success answer is read (at most 16 KiB) and passed on only as `{handoff_url, expires_at}` built again, and only when `handoff_url` is an https URL with no user info on the issuer's host and port, or exactly on the `console_origin` the issuer advertises: anything else is 502 `handoff_refused`, and the link is never passed on. A success that is not JSON (a stream, a page, no type) or cannot be read is 502 `upstream_invalid`. The upstream builds the link from its public app URL (`DEWEE_APP_PUBLIC_URL`), not the request's host, and advertises that URL's origin as `console_origin` in its server check. For a well-formed link off the issuer's origin, the Worker reads `GET /api/client/v1/meta` on the issuer after the reconnect was answered, with no token, cookie or client secret, no redirect followed, within 5 s and 16 KiB. A `null`, absent or malformed `console_origin`, and an issuer without the check (404, a page), leave the issuer's origin as the only one accepted (`handoff_refused`); a check without a usable answer (no answer, a timeout, 408, 429, 5xx, a body that cannot be read) is 502 `upstream_invalid`, an unknown outcome. The upstream's 403 (`forbidden`: not an owner or admin, or `scope_required`), 400 (a channel or a server without OAuth), 404, 429 and `client_unavailable` reach the app as sent. The origin, account and CSRF checks of every POST apply. The rule is `packages/core/src/connector-reconnect.ts`, which the desktop host applies in Rust. |
| `GET /bff/api/workspaces/{id}/traces/{trace_id}` | Relay of the activity group's trace detail, a read: any other method answers 405, and the trace list and every path under a trace answer 404. It takes no query. The trace id is decoded once, must be a UUID (any case, never trimmed, so whitespace or a byte-order mark around it is refused), and is encoded again as one upstream path segment. The upstream's 403 (the Traces surface rule or the scope), 404 `not_found` (a trace that does not exist or is not this member's) and `client_unavailable` (the group off) reach the app as sent. It needs only the `activity` scope. |
| `POST /bff/api/workspaces/{id}/tasks/{task_id}/stop`, `POST …/teams/{team_id}/tasks/{task_id}/approve`, `POST …/reject` | Relay of the stop of the person's own task and the review of a team task, side effects: an `Idempotency-Key` UUID is required and is the only header passed on, a query answers 400 and any other method 405. The stop's body must be `{}`; a review's is rebuilt as `{comment?}` to approve or `{reason?}` to reject, trimmed, at most 2,000 characters. |
| `GET /bff/api/workspaces/{id}/devices`, `GET …/devices/grants`, `POST …/devices/{device_id}/revoke`, `POST …/devices/grants/{grant_id}/revoke` | Relay of the devices group: the signed-in person's own devices and the grants on them, listed and revoked. Any other method on these paths answers 405, and every other path under `devices` answers 404. None takes a query. The id is decoded once, must be a UUID, and is encoded again as one upstream path segment. A revoke is a side effect: the page's `Idempotency-Key` is required and must be a UUID, the JSON body is at most 1 KiB and exactly `{}`, and the origin, account and CSRF checks of every POST apply. It needs the `devices` scope, which sign-in asks for under the same condition as `search`. |
| `GET /bff/api/workspaces/{id}/devboxes`, `GET …/devboxes/{devbox_id}/tasks` | Relay of the DevBox reads: the boxes the signed-in person may read, and one box's recent tasks. Any other method on these paths answers 405, and every other path under `devboxes`, except the three below, answers 404. Neither takes a query (400). The id is decoded once, must be a UUID, and is encoded again as one upstream path segment. They need the `devbox` scope, which sign-in asks for only when the server check reports `supports.devbox` as `true`. |
| `POST /bff/api/workspaces/{id}/devboxes/{devbox_id}/wake`, `…/sleep`, `…/stop` | Relay of the DevBox actions with `{revision, interrupt_tasks?}`; `interrupt_tasks` is refused for a wake. Needs the CSRF token, like every write. Sent upstream once: a 401 renews the token and answers `devbox_not_repeated`, and redirects are not followed. The Worker waits up to 110 seconds; without a usable answer it reports `devbox_result_unknown`. They need the `devbox_control` scope, which sign-in asks for only when the server check reports `supports.devbox` and `supports.devbox_control` as `true`. |
| `GET /bff/api/workspaces/{id}/actions?session_key=&status=`, `POST …/actions/{action_id}/respond` | Relay of the setup cards of one conversation and of answering one. Any other method on these paths answers 405, and every other path under `actions` answers 404. The list always names one `session_key` and takes at most `status=pending`, each once. The action id is decoded once, must be a UUID, and is encoded again as one upstream path segment. An answer is a side effect without a key (the upstream returns the stored outcome for the same answer again): the JSON body is at most 8 KiB and is rebuilt as `{response}` from the fields an answer can have (`selected`, `free_text`, `decision`, `files`), so a secret has no field to travel in. The upstream's 409 `console_required` reaches the app with its `details.console_url`. They need the `actions` scope, which sign-in asks for only when the server check reports `supports.setup_actions` as `true`. `POST …/chat/stream` takes `setup_action_id`, with an empty `message`, to hand a stored answer to the agent. |

Everything else under `/bff/` answers 404 and never falls back to the app page. The relay is a fixed
operation table: it builds each upstream path itself, validates every body key, value and query
parameter, and forwards only the bearer token and the validated JSON. It never forwards the
browser's `Origin`, cookies or headers.

### Mini-app view sandbox origin

When `DEWEE_CHAT_APP_VIEW_ORIGIN` is set, a request for that exact origin (told apart by Host) gets
only the MCP Apps view proxy (`contracts/app-view/`):

- `GET` or `HEAD /` returns the proxy document, with the host origin set to `APP_ORIGIN` and the
  view policy as a header (`frame-ancestors` is `APP_ORIGIN`).
- Any other method on `/` answers 405, and every other path, including `/bff/*` and every asset,
  answers 404.
- It reads no session, sets no cookie and sends none of the app's headers.
- Any other form of the sandbox host name (another scheme or port, a trailing dot, any case)
  answers 404 the same way for every path: never the app, its service worker or the BFF.

The setting must use the app's scheme (`https` in every deployment) and a host name other than
the app's. A loopback or custom-scheme origin, which only the desktop app may use, or the app's
host name on another port (which would share its cookies) turns views off.

The app's own policy then allows `frame-src` for that origin only. While the setting is unset,
malformed or otherwise unusable, no proxy is served, the app keeps `frame-src 'none'`, and
`/bff/session` reports `appViewOrigin: null`, so views stay off. An unusable value is logged once
per isolate, by setting name only. Neither environment sets it yet:
serving it needs a route for the sandbox hostname, which is a separate, reviewed Cloudflare change.

## Security model

- **Tokens stay server-side.** Access and refresh tokens and the client secret live only in this
  Worker and its Durable Objects. The browser holds:
  - `__Host-dewee_session`: an opaque random id. It is `Secure; HttpOnly; SameSite=Lax`, with
    `Path=/` and no `Domain`.
  - `__Host-dewee_csrf`: `HttpOnly; SameSite=Strict`.
- **Session store: one Durable Object per session.** The upstream rotates the refresh token on
  every refresh. A second use of a rotated token, including a concurrent legitimate one, revokes
  the whole sign-in. Refreshes are therefore serialized in a strongly consistent store: a
  single-flight refresh per Durable Object, and the rotated pair is written before it is used.
  - An encrypted cookie cannot do this: two tabs would refresh with the same token.
  - Workers KV cannot either, because it is eventually consistent.
  - The Durable Object deletes itself with an alarm when the refresh lifetime ends. A pending
    sign-in lives 10 minutes and can be completed once.
  - A callback is checked against the pending sign-in's `state` before anything is spent. A
    return with another `state` (a forged cross-site callback) answers `sign_in=failed`, keeps
    the pending sign-in and the login cookie, and the real return still completes.
  - One browser holds one pending sign-in: of two started in parallel, the later one completes.
    The newer sign-in remembers the `state` of up to four it replaced, so the older tab's return
    answers `sign_in=superseded` ("Sign-in continued in another tab") instead of `failed`, and
    leaves the newer sign-in untouched.
- **CSRF.** Every state-changing request needs:
  - an `Origin` exactly equal to `APP_ORIGIN`;
  - no cross-site `Sec-Fetch-Site`;
  - an `x-dewee-csrf` header equal to both the CSRF cookie and the token stored in the session.

  Reads refuse a cross-site `Sec-Fetch-Site`. The page gets the token from `/bff/session`, and the
  Worker sends no CORS headers.
- **Account.** Every tab of a browser shares the one session cookie, so another tab can sign the
  account out and another one in while a page still shows the first.
  - A page names the account it acts for in `x-dewee-account`: the `session.user.id` from
    `/bff/session`, percent-encoded (`src/account-header.ts`, shared with the web app). It knows
    the account from its first session read at start-up, which names none; from then on it names
    it on every relay request and every later `/bff/session` read.
  - **State-changing requests** (the `POST` relay routes and `POST /bff/auth/logout`) must name
    the session's account:
    - a different account is refused with `409 account_changed`;
    - no account at all means a page built before this header existed, refused with
      `409 client_outdated` ("Dewee Chat was updated. Reload to continue.").

    The check runs after the origin check and before the CSRF token compare, so a stale page is
    told the account changed rather than that its token is stale.
  - **Relay reads** (`GET`) naming a different account are refused with `409 account_changed`. A read
    naming no account is still answered, so an older page keeps reading until it reloads.
  - Both refusals happen before any token is loaded or refreshed. The session is read as stored
    (`identity()`, which never refreshes), so nothing reaches the upstream, no token of the other
    account is refreshed for the stale page, and the session is left as it is.
  - `/bff/session` read by a page naming another account answers from the stored session without a
    refresh. Every other session read works as before.
  - Refusals are logged as `bff.account_changed` or `bff.client_outdated` with the operation name
    only, never an account id. Both codes are in the log allowlist.
  - Every relay answer that carries what the upstream answered has the session's account in the
    same `x-dewee-account` header, so a page acting for another account can discard it unread:
    the relayed answer itself, errors included; the Worker's replacement for an upstream answer it
    cannot pass on (`502 upstream_invalid`, `404 client_api_unavailable`, and `upstream_unavailable`
    with the upstream's own 5xx status); and the cached workspace list. The replacement holds
    nothing of the upstream body, but it stands for what the upstream answered this account, so it
    is named like that answer would be. The Worker's own fixed answers carry no account data and
    no header: request validation, the refusals above, a session that ended (`401
    session_ended`, also when the upstream refused a token again after a refresh) and an upstream
    that could not be reached or refreshed (`503 upstream_unavailable`, with no upstream answer
    behind it).
  - The account check reads the stored session (`identity()`) before the access token is loaded,
    so a relay read makes one more Durable Object call than before. The check needs the stored
    account before anything can refresh a token, and keeping it a separate read keeps the
    token path unchanged.
  - Sign-in itself (`/bff/auth/login`, `/bff/auth/callback`) is a top-level navigation and is not
    part of this check.
- **Session lifecycle.**
  - A new session id is minted at sign-in, and a previous session in the same browser is signed
    out.
  - Sign-in returns only to a same-origin app path (`src/return-path.ts`, shared with the web
    app). A `return_to` with `//` or a backslash anywhere, a control or whitespace character, a
    dot segment (`.`, `..`, or percent-encoded), or in the path an encoded slash, backslash or
    `%`, or an encoded unreserved character (a letter, digit, `.`, `_`, `~` or `-`, which an edge
    may decode, so `/%62ff` could become `/bff`) is refused, not normalized, and sign-in returns
    to `/`. The final `Location` is checked again to start with exactly one `/` and not to reach
    `/bff`.
- **Rate limits.** Workers rate limiting bindings run before a request creates or reads a
  Durable Object:
  - `AUTH_IP_LIMIT`: 20 sign-in starts and callbacks per client address per 60 seconds;
  - `AUTH_PENDING_LIMIT`: 5 callbacks per pending sign-in cookie per 60 seconds;
  - `SESSION_IP_LIMIT`: 600 session reads (`/bff/session` with a session cookie, `/bff/api/*`,
    sign-out) per client address per 60 seconds. Any well-formed cookie reaches a Durable Object,
    so this bounds what made-up session ids can cost. A miss writes nothing.

  Over a sign-in limit, or when that limiter cannot answer, the request is refused (fail closed)
  with a redirect to `/login?sign_in=rate_limited` and `Retry-After: 60`. Over the session limit
  the answer is `429 rate_limited` with `Retry-After: 60`; when that limiter cannot answer, the
  request goes through (signed-in people keep working) and `bff.session_limit` is logged. The limits are per Cloudflare
  location and approximate, a guard against floods rather than an exact quota. Each environment
  has its own `namespace_id`; they must not be reused by another Worker in the account.
- **Workspace list cache.** A list that names no open workspace is kept in the session's Durable
  Object for 45 seconds, so a member without one does not send every app request upstream. It is
  dropped at sign-in, on every token refresh and on `?fresh=1`, and never outlives the session.
  The list is passed on unchanged, unfinished (`not_ready`) and `suspended` workspaces included.
- <a id="sign-in-readiness"></a>**Sign-in readiness.** `/bff/auth/login` sends nobody to an issuer
  that cannot take the sign-in. After the cross-site refusal and the sign-in rate limits, and
  before any pending sign-in is created or replaced, it reads `GET <issuer>/api/client/v1/me`
  without a token (`src/issuer-readiness.ts`), the same discovery read the desktop app makes.
  - Only `401` with the contract code `unauthenticated` means ready. No answer, a 404 (client
    API not deployed or switched off), a 5xx, a redirect or any other answer means not ready.
  - The check sends no token, client secret or cookie, never follows a redirect, and gives up
    after 3 seconds, body included, so a slow issuer cannot hold sign-in open longer.
  - Not ready answers `303` to the app's own `/login?sign_in=unavailable`. It creates no pending
    sign-in, sets no cookie, and leaves a sign-in pending in another tab as it was. It logs
    `bff.sign_in` with outcome `issuer_unavailable` and a fixed code (`upstream_unreachable`,
    `upstream_timeout`, `upstream_invalid` or `http_<status>`), never upstream text.
  - A ready answer is kept for 60 seconds per isolate, so sign-in traffic does not become probe
    traffic. An issuer that goes down within that minute still receives sign-in starts until the
    answer expires; from the callback on they end in `sign_in=failed` or `sign_in=unavailable`.
    A failed check is not kept: the next sign-in checks again and goes through as soon as the
    issuer is back.
  - A ready answer only shows that the client API is mounted on `DEWEE_ISSUER`. It does not show
    that this is the intended deployment, that the `dewee-chat-web` redirect URI is registered
    there, or that the client secret is right. A mismatch still ends on the upstream's own
    redirect URI error page or in `sign_in=failed` (`sign_in=unavailable` for a refused secret)
    at the code exchange, so check those when turning sign-in on.
  - From the callback on, an unreachable issuer already ends in `sign_in=failed` or
    `sign_in=unavailable`; the readiness check does not change that path.
- **Sign-in failure reasons** live in `src/sign-in-reasons.ts`, which the web app imports
  (`@dewee/web-worker/sign-in-reasons`), so the redirect and the app's copy share one list.
- **Errors.** A refused access token triggers one compare-and-swap refresh and one retry.
  - Only a refusal of the grant ends the session: `invalid_grant`, or on refresh `unauthenticated`
    (unknown token), `token_expired` or `token_revoked` (revoked or replayed), as the proposed
    upstream contract sends them. The answer is `401 session_ended` and the cookies are cleared.
  - A refusal of the client itself (`invalid_client`, `unauthorized_client`: a wrong or
    half-rotated client secret) keeps every session and answers `503 upstream_unavailable`. It is
    logged as `bff.client_auth_failed`, which operators should alert on. Once the secret is fixed,
    sessions continue. At sign-in it shows `sign_in=unavailable`.
  - A refusal (400 or 401) whose code is neither of these keeps the session, answers `503
    upstream_unavailable` and logs `bff.refresh_unknown_code` with the code only (never a token
    or message; a code outside the known contract codes and `http_<status>` is logged as
    `other`), so a new
    upstream code shows up in the logs instead of passing as an outage.
  - A lost refresh answer ends the sign-in (tracked upstream). If the
    upstream rotated the pair but the answer never arrived (network loss, the 15 s refresh
    timeout, the Durable Object restarting during a deploy), the next refresh sends the old token,
    the upstream treats it as a replay and revokes the sign-in. The app asks to sign in again and
    restores the page. A fix needs the grace window or idempotent refresh proposed upstream.
  - Upstream 4xx error envelopes, including `membership_suspended`, `workspace_inactive`, `client_unavailable`,
    `rate_limited` and `run_in_progress`, pass through unchanged, and so do 2xx answers and event
    streams. A plain upstream 404 (client API switched off) becomes `client_api_unavailable`.
  - An upstream 5xx never reaches the browser as sent. Every 5xx, whatever its content type (an
    edge or proxy HTML page included), keeps its status and gets the Worker's own
    `upstream_unavailable` envelope ("Dewee is not reachable. Try again."), with the upstream's
    `Retry-After` only when it is whole seconds (as the header and as `retry_after_seconds`); an
    HTTP-date `Retry-After` is dropped. A redirect, or a 2xx or 4xx (other than the plain 404
    above) that is neither JSON nor an event stream, becomes `502 upstream_invalid`. Nothing else
    of the upstream body or headers, such as messages, traces or host names, is passed on; the log
    line `bff.relay` carries only the operation name and the status.
- **Logs.** Logs carry only event names, operation names, status and error codes. They never
  contain a token, a code, a cookie or a request body.
- **Headers.** Every response carries:
  - a CSP with `frame-ancestors 'none'`, `style-src 'self'` and `font-src 'self'`: no inline styles
    and no third-party origin (the fonts are self-hosted by `@dewee/ui`);
  - HSTS;
  - `X-Content-Type-Options`, `Referrer-Policy`, COOP and a `Permissions-Policy`.

  Hashed `/assets/*` are cached for a year as immutable. Everything else, including `index.html`,
  `sw.js`, `registerSW.js` and the manifest, is revalidated on every load.
- **Service worker.** Assets use `html_handling: "none"`, so `/index.html` is served as itself. The
  service worker precaches `/index.html` and serves it for app navigations; with the default
  handling the Worker answered it with a 307 to `/`, which the CSP's `upgrade-insecure-requests`
  turned into an `https` request on a local `http` origin, and the precache failed. Paths under
  `/bff`, `/api` and `/auth` are excluded from that navigation fallback and always reach the
  Worker.

## Configuration

| Name | Kind | Value |
| --- | --- | --- |
| `APP_ORIGIN` | var (`wrangler.jsonc`) | This app's exact origin. The redirect URI is `APP_ORIGIN` + `/bff/auth/callback`. |
| `DEWEE_CHAT_SIGN_IN_ENABLED` | var (`wrangler.jsonc`) | Exactly `1` offers sign-in. `1` on staging; `0` (dark) in production and for local `wrangler dev`. |
| `DEWEE_ISSUER` | secret | The Dewee issuer origin of the environment. Not committed. |
| `DEWEE_CHAT_WEB_CLIENT_SECRET` | secret | The confidential client secret (`dcs_` + 43 characters), issued by the Dewee operator. |
| `DEWEE_CHAT_APP_VIEW_ORIGIN` | var (`wrangler.jsonc`) | Optional. The exact origin (lowercase, no path) that serves the mini-app view proxy; see [Mini-app view sandbox origin](#mini-app-view-sandbox-origin). Unset in every environment. |

Sign-in is offered only while all three are set: the variable is `1`, the issuer is an exact
origin (`https`, or `http://localhost` / `http://127.0.0.1` for local development only), and the
secret has the expected shape. `DEWEE_ISSUER` is a secret only to keep the issuer hostname out of
this repository. It is not confidential: `/bff/session` and the sign-in redirect show it to
every visitor, so nothing may rely on it being hidden. Otherwise `/bff/session` reports `unavailable`, the
relay answers 503, and the app explains that sign-in is not available.

### Turning sign-in on

Staging has it on; production stays off. For an environment, first put both secrets (the release
workflow does not manage them; each is entered on standard input, never on the command line):

```sh
cd apps/web-worker
pnpm exec wrangler secret put DEWEE_ISSUER --env <env>
pnpm exec wrangler secret put DEWEE_CHAT_WEB_CLIENT_SECRET --env <env>
```

Then set `DEWEE_CHAT_SIGN_IN_ENABLED` to `"1"` for that environment in a reviewed pull request,
which the next release of that environment deploys. The upstream registers the redirect
`APP_ORIGIN` + `/bff/auth/callback` for this client per environment. `src/wrangler-config.test.ts`
pins production and local development at `"0"` and accepts `"0"` or `"1"` on staging, so turning
on another environment also changes that test.

**Rollback.** Set the staging variable back to `"0"` in a reviewed pull request; the next release
deploys it. The test accepts either staging value, so this one-line change passes CI without a
test change.

**Kill switch.** `pnpm exec wrangler secret delete DEWEE_CHAT_WEB_CLIENT_SECRET --env <env>` takes
effect at once: no new sign-in, refresh or relay call. The upstream flags stay the authority.

**What neither ends.** With the variable at `"0"` or the client secret removed, the Worker can no
longer reach the upstream for a session: sign-out still deletes the session here but answers
`revoked: false`, and the upstream sign-in is not revoked. Sessions nobody signed out of stay
stored, and valid upstream, until their refresh lifetime ends, and they come back if sign-in is
turned on again before then. To end sign-ins at once, use the upstream kill switch or revocation,
which stays the authority. After the kill switch, turning sign-in on again needs the operator to
release the client secret and put it again; the variable alone is not enough.

## Deploying

The release workflow (`.github/workflows/release.yml`) deploys:

- **staging, on beta releases,** from the `web` job, before the release is published. The bundle
  attached to a beta release is the labelled demo build, but staging is public, so the job
  rebuilds without demo data (`VITE_DEWEE_DEMO` empty) and deploys that: until sign-in is turned
  on there, staging shows the real app explaining that sign-in is not available yet. A failed
  deploy fails the `web` job, so the release stays a draft.
- **production, on stable releases from `main`,** from the `web-production` job, only after
  `publish` succeeded: the owner approved the release and every artifact (web and desktop)
  built. It deploys exactly the web bundle attached to the published release. A failed deploy
  leaves the release published and chat.dewee.sh on its previous build; re-run the job.

Both use the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

Cloudflare change policy from the owner:

- Add only new records or projects for `chat.dewee.sh` and `staging.chat.dewee.sh`.
- Never change or delete existing records of other hosts.
- Never change account or security settings.
- Record every change on issue #36.

The Worker custom domain creates the proxied DNS record for its hostname on the first deploy. The
Durable Object class `BffSession` is created by migration `v1`.

## Local development

```sh
pnpm --filter @dewee/web build
cd apps/web-worker
# .dev.vars (never committed): DEWEE_CHAT_SIGN_IN_ENABLED=1, DEWEE_ISSUER=<issuer>, DEWEE_CHAT_WEB_CLIENT_SECRET=<secret>
pnpm exec wrangler dev   # http://localhost:5173, the upstream's local redirect
pnpm test                # plain fetch-handler and session-store tests (no Workers runtime needed)
```

## What the web app does with the BFF

- **First render.** The page shows a loading skeleton at once and asks `/bff/session` with a
  2.5 second timeout and one quick retry. The app mounts only once the answer is known, so a
  signed-in deep link is never sent to sign-in by a guess. When the BFF does not answer, the page
  says Dewee Chat cannot be reached and retries every 15 seconds, when the browser comes back
  online, and on Try again. When the BFF answers `429`, the page says Dewee Chat is busy, skips
  the quick retry and tries again after the answer's `Retry-After` (its JSON
  `retry_after_seconds`, else the header; between 5 seconds and 5 minutes, 15 seconds when none
  is given), or on Try again.
- **Sign-in outcome.** A failed browser step returns to `/login?sign_in=<reason>` with one of
  `denied`, `failed`, `expired`, `unavailable`, `rate_limited` or `superseded`. The app reads the value once,
  removes it from the address, and shows human English or Vietnamese copy; anything else is
  ignored.
- **Session ended.** When a request finds the session gone without the user signing out (for
  example after a lost refresh answer, which the upstream treats as a replay), the app asks to sign
  in again and returns to the same page afterwards.
- **Signed in again in another tab.** The same person signing in again replaces the CSRF token, so a
  page that has not read the session since is refused with `403 csrf_failed`. The Worker checks the
  token before it reads an upload, loads or refreshes a token or calls the upstream, for every
  state-changing route, so nothing ran. The page reads the session once (one read for all requests
  refused meanwhile, given up after 10 seconds) and, while it is still the page's own account's,
  sends the refused request once more with the same body and `Idempotency-Key`, and never a third
  time. A file goes out twice at most, whatever refused it. The refused request is not sent again (the
  app may still repeat a plain read, as it does after any brief failure):
  - when another account or nobody is signed in: the page then ends its session or shows the account
    change, as described in this list;
  - when the account signed out here, or another tab announced a sign-out, after the request was
    made, even if the same person is signed in again (the sign-out request itself is still repeated);
  - when the caller cancelled, or the session could not be read;
  - when the answer names an account: it was relayed from the upstream, which may have acted.

  A refused request that could not be sent again while the page is still signed in (the session could
  not be read, or a sign-out was announced) is shown as not sent, with a way to try again. A repeat
  that gets no answer may have run, so its outcome stays unknown.
- **Account changed in another tab.** A page is bound to the account of the first session it read
  and sends it as `x-dewee-account` on every request. It never takes the CSRF token of a session
  for another account. It learns the account changed from any of these:
  - a session read for another account. An idle page reads the session again when another tab of
    the app announces a sign-out (once more after a read already under way, which may have been
    sent before the sign-out), and when it is shown or focused (at most once every 5 seconds,
    because session reads count against the per-address session limit that relay requests share);
    a busy page finds out from its next request;
  - a `409 account_changed`;
  - a relay answer of any status (success or error) naming another account.

  A read that finds no session at all ends the page's session, as a `401` does. A session that
  belongs to the page's own account again by the time it is read (the other account signed out
  and this one back in) is not a change: the page goes on with it.

  That is the end of the previous account's session on this device. The page:
  - sends nothing more and discards answers for the other account unread. The error is
    `ACCOUNT_CHANGED`, the desktop host's code for the same outcome;
  - never switches to the other account, so nothing of the previous one is carried into it;
  - aborts its open answer streams and delivers nothing more from them;
  - takes the app down and shows one full screen, with nothing of the previous account behind or
    under it: the heading "You're now signed in as <name> in another tab" in English or
    Vietnamese, which takes focus so a screen reader says it, the line "Unsent messages from the
    previous account were not kept.", and one action, continue as that account, which starts
    the app again from its home page;
  - ends the previous account on the device once: the workspace menu bridge and the watch on
    other tabs stop, then the shell's session end runs as a sign-out's does. Device control is
    stopped, the shown identity, workspace list and dock are cleared, and the account's unsent
    and unsettled messages are discarded. The account's server data (the query cache) goes with
    the app, whose runtime holds it, so whoever uses the device next sees none of it.
- **Page out of date.** A `409 client_outdated` shows "Dewee Chat was updated" / "Reload to
  continue." in English or Vietnamese, over the app and below its top bar, with one action:
  Reload. The app stays as it was underneath, so unsent text can still be copied. Reload goes
  through the PWA host: a waiting new version is activated, and otherwise the page reloads past
  the cached app shell, so an installed app does not load the same outdated bundle again. A send
  refused this way shows as not sent, with the reason.
- **Workspaces.** The shell's workspace menu lists every workspace the member can open and switches
  through the adapter, which reads membership again first (`?fresh=1`). A refusal keeps the current
  workspace; any other failure keeps the shell's hold on side effects until the adapter has read the
  list again and confirmed the active workspace (retried with backoff). The last choice is
  remembered per server and person. A slow workspace list does not hold up the first screen.
- **No open workspace.** A screen that finds no open workspace offers Try again. Pressing it reads
  the list with `?fresh=1` (the press is recognised by the browser's user activation), so a
  workspace that has just been set up opens at once. The no-workspace notice's own rechecks (see
  [Architecture](../../docs/ARCHITECTURE.md)) are always fresh. Other automatic reads and retries take the BFF's
  45-second cached answer, except within the browser's few-second activation window after any
  press, and in a browser without the User Activation API, where every read is fresh. A list that cannot be read is reported as that failure, not as "no
  workspace".

## Known limits

- Several things wait on upstream follow-ups:
  - starting a brand-new conversation: the relay has no route to create an empty conversation
    (tracked upstream). The web app shows it as not available yet;
  - a lost refresh answer ends the sign-in (tracked upstream, with a proposed grace window or
    idempotent refresh);
  - run status;
  - answering a setup card on a server without the `actions` entry, or with an earlier sign-in: a
    card in a streamed turn (`ui_action`) is then shown read only, with a link to the conversation in
    the Dewee console at the `console_origin` the server last named, else at the issuer's address.
    The Worker reads the server check for it at sign-in and after each token refresh (no usable
    answer keeps the last one); a page already open uses the new one from its next load. A card that
    comes while its conversation is open is kept in memory for that account and conversation, until
    a reload or a sign-out; one that comes while the conversation is not open is not shown.
