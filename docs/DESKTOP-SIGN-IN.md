# Desktop sign-in and client relay

Status: implemented against the published client OAuth contract and tested with a local fake
issuer only. Not verified against a live server; the staging smoke runs after upstream
enablement. Gate evidence stays in [plans/EVIDENCE.md](../plans/EVIDENCE.md).

Dewee Desktop is the public OAuth client `dewee-desktop` of a Dewee server (`<issuer>`). The
native host (Rust, `apps/desktop/src-tauri/src/auth/`) runs sign-in, keeps every credential and
calls the client API. The WebView sees display identity and server answers only.

## Sign-in

1. The person picks Dewee Cloud (fixed issuer) or a self-hosted `https://` origin.
2. Discovery calls `GET <issuer>/api/client/v1/me` without a token: `401 unauthenticated` means
   the server offers this app's sign-in, `404` means it does not (`not-offered`), no answer means
   `unreachable`. The client API reports no server version, so none is shown.
3. The host checks the OS secure store first and refuses (`secure-store`) before any browser
   opens when it is unavailable. There is no plaintext fallback.
4. It binds a one-shot listener on `127.0.0.1` with an ephemeral port (RFC 8252), then opens the
   system browser at `<issuer>/oauth/client/authorize` with PKCE S256, a random `state`, and
   `redirect_uri=http://127.0.0.1:<port>/callback`.
5. The listener answers only `GET /callback`, requires the exact `state`, refuses repeated
   parameters, and closes on success, timeout (5 minutes) or cancel.
6. The code is exchanged at `/api/client/v1/auth/exchange`. The host then reads `/me` and
   `/workspaces` (first `ready` workspace) for display identity, stores the refresh token in the
   secure store and makes the account active.

HTTP calls never follow redirects. Request URLs are built from the issuer origin and fixed paths;
WebView input becomes a path segment only after validation.

## Tokens

- Access tokens live in process memory only. Refresh tokens live in the OS secure store (macOS
  Keychain, Windows Credential Manager, Linux Secret Service) under the service
  `sh.dewee.desktop`. Each value is its own small entry, because Windows caps an entry at
  2,560 bytes: `accounts` lists short account ids (24 hex characters of SHA-256 over issuer and
  user id) and the active one, `account:<id>` holds display identity (text clipped to 128
  characters), `refresh:<id>` the refresh token. A device keeps at most 20 accounts.
- Refresh is single-flight: every use of an account's tokens goes through one lock, because the
  server ends the whole sign-in when a refresh token is presented twice. A second app instance
  hands over to the first for the same reason.
- A rotated refresh token is stored before it is used. If storing fails, the host revokes it and
  ends the session.
- Only the server's own refusal of the refresh token ends the session: `invalid_grant`,
  `invalid_client`, `unauthenticated`, `token_expired` or `token_revoked`. Network errors, 5xx,
  429 and a 400 or 401 without the server's error envelope keep it.
- At start the host loads the stored session, then confirms it with one refresh in the
  background, so a sign-in that ended while the app was closed ends at the next start.
- After a 401 on a relay call, the host refreshes once and retries once. A chat turn is retried
  only when the 401 came before the turn was accepted.

## Session changes

The host numbers every session change and sends the event `dewee://session` with
`{generation, session}`; `auth_session` returns the same shape. The WebView applies a snapshot
only when its number is newer, sets the transport state first, then notifies the app's session
observer, which resets account state and opens the sign-in screen when the session ends.

Sign-out revokes the sign-in on the server (bounded wait), then deletes the refresh token and the
account entry. The local deletion happens even when the server cannot be reached; that sign-in
then expires on the server without any holder.

Several accounts can be stored; one is active. Switching refreshes the chosen account first; a
stored account whose sign-in ended is removed.

## Native commands

Each command is declared in `build.rs` and granted to the main window in
`capabilities/default.json`. None returns a token, and there is no generic request command.

| Command | Purpose |
|---|---|
| `auth_session` | Current session snapshot |
| `auth_discover` | Check a server (`origin`, `kind`) |
| `auth_begin` | Sign in through the browser; `onWaiting` channel receives the expiry time |
| `auth_cancel`, `auth_reopen` | Cancel or reopen the pending browser step |
| `auth_accounts`, `auth_switch`, `auth_sign_out` | Stored accounts |
| `client_workspaces`, `client_agents`, `client_sessions` | Client API reads |
| `client_history`, `client_abort` | Chat history and stop |
| `client_stream` | Send a chat turn; events arrive on the `onEvent` channel |

Sign-in failures are `{reason}` with `unreachable`, `not-offered`, `expired`, `denied`,
`cancelled`, `secure-store` or `failed`. Relay failures use the client error shape
(`{code, message, retryable?, retryAfterMs?, details}`) so `classifyError` handles them:

| Client API answer | Code |
|---|---|
| 401, or refresh refused | `UNAUTHENTICATED` |
| `membership_suspended` | `TENANT_ACCESS_REVOKED` |
| `forbidden`, `scope_required`, `origin_not_allowed`, `admin_required` | `PERMISSION_DENIED` |
| `client_unavailable` (Gateway flag off) | `NOT_IMPLEMENTED` |
| other 404 | `NOT_FOUND` |
| 409 `run_in_progress` | `SESSION_CONFLICT` |
| 429 | `RATE_LIMITED`, retryable, `retryAfterMs` |
| other 400 | `INVALID_REQUEST` |
| 5xx or no answer | `UNAVAILABLE` for reads, `INTERNAL` for a chat turn or stop |

`details.relay_code` keeps the server's code.

## Not yet

- Feature capabilities stay gated and Gateway RPC requests answer `NOT_IMPLEMENTED`: no screen
  uses the relay yet, and the client API's shapes differ from Gateway RPC.
- Linux needs a running Secret Service (GNOME Keyring, KWallet); without it sign-in is refused.
