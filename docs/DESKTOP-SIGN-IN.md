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
3. Before any browser opens, the host checks the OS secure store and the account count. It
   refuses with `secure-store` when the store is unavailable (there is no plaintext fallback),
   and with `account-limit` when the device already keeps 20 accounts. It also makes a
   connection to itself and requires the account check in step 5 to find it and to attribute
   it to the app's own computer account. When the system blocks that check, it refuses with
   `local-check`, and the app asks the person to sign in on another device or to ask whoever
   manages the computer. It never signs in unchecked.
4. It binds a listener on `127.0.0.1` with an ephemeral port (RFC 8252) and builds the sign-in
   address `<issuer>/oauth/client/authorize` with PKCE S256, a random `state`, and
   `redirect_uri=http://127.0.0.1:<port>/callback`. How it reaches the system browser depends on
   the platform:
   - **Linux:** the opener plugin starts the browser at `http://127.0.0.1:<port>/start`, which
     carries no secret. The listener answers `GET /start` with a `302` to the sign-in address,
     with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. It does so as often as
     asked, so reload, Back and opening the page again all work; there is no cookie and no
     one-time state.
   - **macOS:** the sign-in address goes to the system's URL handler (`NSWorkspace`) directly,
     so no helper process carries it on its command line.
   - **Windows:** the opener plugin starts the browser with the sign-in address.

   "Open the sign-in page again" opens the same address the same way.
5. Each connection to the listener is first checked, and only then served.
   - **Check (Linux).** Before anything is read or sent, the listener asks the kernel which
     computer account owns the connecting end. It asks about that one connection
     (`sock_diag`), so a check costs the same however many sockets the computer has. Where the
     kernel does not offer that, the listener reads the socket table instead (`/proc/net/tcp`,
     and `/proc/net/tcp6` for a dual-stack socket), matching only the established connection;
     each read costs more the more sockets the computer has. Checks running at once share
     reads: one read runs at a time, and a check uses the first read that started after the
     check did, so a check waits for the read under way and the next one, not for one read per
     check. Each sign-in uses the first of the two lookups that passes the self-connection
     check in step 3.
   - A connection owned by another account is closed without a byte read or sent. It gets no
     redirect from `/start`, never takes a slot, and even with the exact `state` cannot end the
     wait.
   - At most 16 checks run at once. While all of them run, new connections wait in the
     system's queue in arrival order; none is closed to make room. A connection whose check
     takes more than 2 seconds is closed, and the wait goes on. If the lookup stops working
     altogether, the sign-in ends with `local-check`.
   - On Windows and macOS every connection passes the check.

   A connection that passed takes one of 16 slots and is served on its own task. The listener
   reads the request line within a 2-second deadline and decides on it alone:
   - Only `GET /callback` with the exact `state` (compared in constant time, no repeated
     parameters) is this sign-in's callback. It marks the connection busy, its head is read in
     full, and it ends the wait.
   - On Linux, exactly `GET /start` (no query, no other path) has its head read in full. With
     exactly one `Host` header naming `127.0.0.1:<port>` it gets the redirect; with any other
     `Host`, or none, it gets a 400. Either way it does not mark the connection busy and does
     not end the wait.
   - Any other request line, including a bare line break, another path or method, and a callback
     with a wrong or missing `state`, gets a 400 page at once and its connection is closed,
     without waiting for the rest of its head. The listener keeps waiting.
   - A new connection beyond 16 closes the oldest idle one, meaning one that has not sent a
     complete request line yet. A busy connection is never closed for a newcomer; when all 16
     are busy, the newcomer is closed instead.

   Only a request that already carries the exact `state` can hold a slot, so idle or
   speculative connections, or a flood of requests without that `state`, never keep the
   browser's callback out, and nothing delays a cancel or the timeout. The listener closes on
   the valid callback, the timeout (5 minutes) or a cancel. The result page follows the app
   language (English or Vietnamese).

   On Linux, when another account's connection was turned away and, 5 seconds later, still no
   connection has come from the app's own account, the waiting screen says that the browser may
   run under another computer account, and suggests a browser under the person's own account or
   another device. The hint goes away once the person's browser connects. It never ends the
   sign-in, because another account could trigger it.

   Other accounts on the same computer: the sign-in address carries `state`, and other accounts
   may be able to read the arguments of processes. So the app does not expose the sign-in
   address on the process command line:
   - **Linux:** only the start address, which carries no secret, is on the command line. The
     account check keeps other accounts from getting the redirect, from taking a slot and from
     completing the sign-in. It cannot keep them from connecting: their connections wait in the
     same queue as the browser's, so another account can still slow a sign-in down. With the
     socket-table fallback, it can also make one of the browser's requests fail: if another
     account fills the socket table until the check cannot finish within 2 seconds, that request
     is closed unanswered, and reloading the page in the browser tries again. The sign-in never
     accepts a request whose owner is unknown. Measured runs are listed below; they do not prove
     that no load could ever stop a sign-in. The person's browser must run under the same
     computer account as the app.
   - **macOS:** no helper process carries the address on its command line.
   - **Windows:** other standard accounts cannot read another account's process arguments, so
     nothing changes there.
   - **On every platform:** programs running under the person's own account, and running the
     app as an administrator (root), are outside this protection.

   Verified so far:
   - unit tests on every platform with an injected account lookup and start page, including a
     slow lookup under a connection flood from another account, for `/start` and the callback;
   - the kernel answer and table parsing against fixed messages and rows;
   - on Linux CI, both real lookups on a self-connection, over IPv4 and dual-stack;
   - on a Linux runner (Ubuntu 22.04) with two accounts, the real lookup and a stand-in
     browser: the other account got no byte back from `/start` or the callback, even with the
     exact `state`, over IPv4 and dual-stack. While it also flooded the listener with
     connections and held many sockets, the browser's first request to `/start` and to the
     callback succeeded in every trial. With the socket-table fallback forced and a large
     socket table, 1 of 20 callbacks was closed unanswered because its check passed the
     2-second limit, and the slowest success took over 3 seconds. That run used the earlier
     fallback, in which every check read the table on its own; the shared reads described in
     step 5 have not been re-run on that two-account setup;
   - unit tests that checks share table reads and never use a read that began before they
     asked, that exactly 16 checks run at once while later connections wait their turn, and
     that a failed accept is retried after a pause instead of ending the sign-in;
   - for the shared reads, a development-machine measurement only (WSL on Windows, pinned to
     two cores, about 200,000 table rows), not a CI or release gate: one read took about 0.2 s,
     and the slowest of 16 reads at once took 1.5 to 1.7 s before any lookup work. A script
     that shared reads the same way measured the slowest of 16 checks at 0.42 to 0.46 s over 10
     trials, two reads each; one earlier batch of three trials reached 1.6 s;
   - on macOS CI, the real `NSWorkspace` hand-off called off the main thread, with addresses
     that open nothing.

   Not yet verified on real systems:
   - a distribution-packaged browser, a Snap browser and a Flatpak browser under two accounts
     on one Linux computer;
   - the redirect from `/start` in real browsers;
   - on a real Mac, the hand-off of a real sign-in address, and that no process with the address
     appears for another account, with the browser cold and already running. No automated test
     opens a real address on macOS;
   - a second standard Windows account.
6. The code is exchanged at `/api/client/v1/auth/exchange`. The host then reads `/me` and
   `/workspaces` (first `ready` workspace) for display identity, stores the refresh token in the
   secure store and makes the account active. A cancel that reaches the host before this point
   wins: the new sign-in is revoked and nothing is stored. A cancel that arrives after the host
   stored the sign-in does not undo it: the person approved in the browser, so the app shows them
   signed in. Signing in again to an account the
   device already keeps revokes the sign-in it replaces (bounded, best effort), so the device
   holds one sign-in per account.

HTTP calls never follow redirects. Request URLs are built from the issuer origin and fixed paths;
WebView input becomes a path segment only after validation.

## Tokens

- Access tokens live in process memory only. Refresh tokens live in the OS secure store (macOS
  Keychain, Windows Credential Manager, Linux Secret Service) under the service
  `sh.dewee.desktop`. Each value is its own small entry, because Windows caps an entry at
  2,560 bytes: `accounts` lists short account ids (24 hex characters of SHA-256 over issuer and
  user id) and the active one, `account:<id>` holds display identity (text clipped to 128
  characters), `refresh:<id>` the refresh token. A device keeps at most 20 accounts.
- Secure-store calls run on blocking threads, never on the async runtime or the main thread.
  Listing accounts reads a cached list, refreshed after every store write; the start reads only
  the list, the active account's entry and its token.
- Refresh is single-flight: every use of an account's tokens goes through one lock, because the
  server ends the whole sign-in when a refresh token is presented twice. A second app instance
  hands over to the first for the same reason.
- A rotated refresh token is stored before it is used. If storing fails, the host revokes it and
  ends the session.
- Only the server's own refusal of the refresh token ends the session: `invalid_grant`,
  `invalid_client`, `unauthenticated`, `token_expired` or `token_revoked`. 5xx, 429 and a 400 or
  401 without the server's error envelope keep it.
- A network error does not always keep the session. With strict rotation, a refresh whose
  answer was lost after the server rotated the token leaves the app holding a token the server
  already used. The host sends that refresh once more with the same token: if the first request
  never arrived, this one works; if it did, the server reads the second as reuse and ends the
  sign-in. The session then ends at once with the `ended-for-safety` notice, instead of at the
  next call. If the retry gets no answer either, the session is kept; when the next refresh is
  then refused as reuse, the session ends as an ordinary refusal, without the notice. The client cannot avoid this on its own; a refresh grace window or an
  idempotent refresh on the server would (requested upstream in
  [nextlevelbuilder/dewee#3377](https://github.com/nextlevelbuilder/dewee/issues/3377), shared
  with the web client).
- At start the host loads the stored session, then confirms it with one refresh in the
  background, so a sign-in that ended while the app was closed ends at the next start. That
  start refresh also widens the window for the lost-answer case above.
- After a 401 on a relay call, the host refreshes once and retries once, as the same account
  only. The request records the session generation it was sent under; when the active account
  changed in between, the retry is not sent and the call fails with `ACCOUNT_CHANGED`. The same
  check runs before an answer is handed back, so an answer for the previous account is never
  delivered after a switch. A chat turn is retried only when the 401 came before the turn was
  accepted, under the same rule; once a turn is running, its events stop being forwarded when the
  session changes, and the turn fails with `ACCOUNT_CHANGED` (or `UNAUTHENTICATED` after a
  sign-out) instead of ending as if it had finished.

## Session changes

The host numbers every session change and sends the event `dewee://session` with
`{generation, session, secureStore}`; `auth_session` returns the same shape. `secureStore` is
`keychain`, `credential-manager` or `secret-service`, so messages name the store the person
knows. A signed-out session may carry a `notice`: `local-copy-pending`, `local-copy-kept`,
`record-unreadable`, `record-unavailable` or `ended-for-safety`;
the sign-in screen explains it. The WebView applies a snapshot only when its number is newer,
sets the transport state first, then notifies the app's session observer. The observer is the
one session-end path: it runs the shell's session-end routine (device control stops first when
the account leaves), resets account state and opens the sign-in screen.

Sign-out of the active account always ends the session, whatever the secure store does. The host
clears the session and tells the WebView at once, without waiting for the store. It then deletes
the refresh token and the account entry, sends a second snapshot with a notice if the store
refused, and revokes the sign-in on the server with the token it held in memory (bounded wait).
- Every stored sign-in carries a random sign-in id (24 hex characters), new at each sign-in and
  kept when its token rotates.
- When the store refuses the deletion (a locked keychain, a stopped Secret Service), the host
  writes a tombstone to `signed-out-accounts.json` in the app data directory. It holds only the
  account id (already a SHA-256 prefix of server and user id), the id of the exact sign-in that
  was signed out, and the sign-out time: no token, email or name. It is written to a temporary
  file and renamed into place. The account is hidden from the list, and the signed-out session
  carries `local-copy-pending`.
- A tombstone applies only to the sign-in it names. No decision compares times, so a system
  clock that moved (a manual change, a network time correction, a restored virtual machine)
  never changes an outcome: the person's own sign-out always matches the sign-in it ended, and a
  later sign-in to the same account has a new id that no earlier tombstone names.
- A tombstoned sign-in is never restored. The host finishes its sign-out the next time it can
  use the store: at the next start (in the background, after the window opens), or when it lists
  accounts, starts a sign-in, switches or signs out. Nothing polls the store. It revokes with the
  stored token when the store can read it (that token is used for nothing else), deletes the
  entries, and clears the tombstone only after the deletion succeeded. A tombstone that names
  another sign-in than the stored one is dropped without touching that sign-in. Signing in again
  also clears the account's tombstone once the new sign-in is stored; if that rewrite fails (for
  example, the file is held open), the old entry stays harmless and a later start drops it.
- When the tombstone file cannot be opened at start (another program holds it, permission is
  denied), the host restores no account, offers no stored account in the list and refuses to
  switch to one, but marks, revokes and deletes nothing. The signed-out session carries
  `record-unavailable`. The host reads the file again at the next store access (listing
  accounts, signing in, switching, signing out) or the next start; once it reads it, the stored
  accounts are offered again. The notice stays until the person signs in or switches, because it
  still explains why nobody was signed back in. A sign-in made meanwhile is used normally.
  Nothing is written to the file before it has been read, so no unread entry is lost.
- When the tombstone file is damaged (it reads, but is not a valid list), which sign-ins were
  signed out is unknown. The host restores no account and treats every sign-in stored before
  this run as signed out: once the store can list them, it tombstones the exact sign-in of each,
  replaces the file, and then revokes and deletes them as above. A sign-in made in this run is
  never marked, even when the store could list accounts only after it was stored (a store that
  failed briefly while the person signed in); otherwise the app would show a sign-in it had
  already revoked and deleted. The signed-out session carries `record-unreadable`, and the sign-in screen
  explains why the person was signed out. The damaged file is replaced only once every stored
  sign-in is marked, and the host retries the rewrite at each later store access.
- Known limit: when the file is damaged and also cannot be replaced or removed across restarts,
  each start treats the sign-ins stored before it as signed out again, with the same notice.
  Without the file the app cannot tell signed-out sign-ins apart, so it keeps the safe outcome.
- Known limit: when the file stays impossible to open across restarts, each start asks the
  person to sign in, with `record-unavailable`, and revokes nothing.
- When the tombstone cannot be written either, the session still ends, and the signed-out
  session carries `local-copy-kept`. The sign-in screen says plainly that this device may still
  hold the sign-in, that a restart may restore it, and how to remove it: sign out again once the
  store is unlocked, or delete the `sh.dewee.desktop` entries in the store.
- When the server cannot be reached, the local deletion still happens; that sign-in then expires
  on the server without any holder.
- Signing out a stored account that is not in use needs the store, to read its token.

Several accounts can be stored; one is active. Switching refreshes the chosen account first; a
stored account whose sign-in ended is removed.

## Native commands

Each command is declared in `build.rs` and granted to the main window in
`capabilities/default.json`. None returns a token, and there is no generic request command.

| Command | Purpose |
|---|---|
| `auth_session` | Current session snapshot |
| `auth_discover` | Check a server (`origin`, `kind`) |
| `auth_begin` | Sign in through the browser (`origin`, `kind`, `locale`); `onWaiting` channel receives the expiry time |
| `auth_cancel`, `auth_reopen` | Cancel or reopen the pending browser step |
| `auth_accounts`, `auth_switch`, `auth_sign_out` | Stored accounts |
| `client_workspaces`, `client_agents`, `client_sessions` | Client API reads |
| `client_history`, `client_abort` | Chat history and stop |
| `client_stream` | Send a chat turn; events arrive on the `onEvent` channel |

Sign-in failures are `{reason}` with `unreachable`, `not-offered`, `expired`, `denied`,
`cancelled`, `secure-store`, `account-limit`, `local-check` or `failed`. Relay failures use the client error shape
(`{code, message, retryable?, retryAfterMs?, details}`) so `classifyError` handles them:

| Client API answer | Code |
|---|---|
| 401, or refresh refused | `UNAUTHENTICATED` (`details.relay_code` `signed_out_for_safety` after a lost refresh answer) |
| The active account changed while the request ran | `ACCOUNT_CHANGED` (classified `unknown`; the WebView shows its message in the app language) |
| `membership_suspended` | `TENANT_ACCESS_REVOKED` |
| `forbidden`, `scope_required`, `origin_not_allowed`, `admin_required` | `PERMISSION_DENIED` |
| `client_unavailable` (the server's switch for this client is off) | `NOT_IMPLEMENTED` |
| other 404 | `NOT_FOUND` |
| 409 `run_in_progress` | `SESSION_CONFLICT` |
| 429 | `RATE_LIMITED`, retryable, `retryAfterMs` |
| other 400 | `INVALID_REQUEST` |
| 5xx or no answer | `UNAVAILABLE` for reads, `INTERNAL` for a chat turn or stop |

`details.relay_code` keeps the server's code.

## Demo and beta builds

Development (`tauri dev`) and beta builds (`VITE_DEWEE_DEMO=1` in the build environment) show
labelled sample data, and they share the app identifier and secure-store service with stable
builds. Their host keeps no session: it never restores, refreshes or uses a stored sign-in.
`auth_session` answers signed out, sign-in commands fail with `not-offered`, and relay commands
fail with `NOT_IMPLEMENTED`.

## Not yet

- Feature capabilities stay gated and Gateway RPC requests answer `NOT_IMPLEMENTED`: no screen
  uses the relay yet, and the client API's shapes differ from Gateway RPC.
- Linux needs a running Secret Service (GNOME Keyring, KWallet); without it sign-in is refused.
