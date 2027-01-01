# Desktop sign-in and client relay

Status: implemented against the published client OAuth contract and tested with a local fake
issuer only. Not verified against a live server; the staging smoke runs after upstream
enablement. Gate evidence stays in [plans/EVIDENCE.md](../plans/EVIDENCE.md).

Dewee Desktop is the public OAuth client `dewee-desktop` of a Dewee server (`<issuer>`). The
native host (Rust, `apps/desktop/src-tauri/src/auth/`) runs sign-in, keeps every credential and
calls the client API. The WebView sees display identity and server answers only.

## Sign-in

1. The person picks Dewee Cloud (the issuer fixed when the app was built, see
   [Stable and beta builds](#stable-and-beta-builds)) or a self-hosted `https://` origin.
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
     each read costs more the more sockets the computer has, so checks running at once share
     reads. A check registers its connection before it waits. Only one read of a table runs at
     a time; it looks, in one pass, for every connection registered before it started and for
     no other, and when it ends it decides all of them at once. A check that registers while a
     read runs is decided by the next read, together with every other check that registered by
     then. So a check waits for at most the read under way and one more, however many checks
     arrive meanwhile. That bound is per table: a connection the IPv4 table does not list is
     looked up the same way again in the IPv6 table. A failed read decides nothing; the check
     that ran it gets the error, and the others wait for the next read. Each sign-in uses the
     first of the two lookups that passes the self-connection check in step 3.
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
     socket-table fallback, it can also make one of the browser's requests fail: a check can
     take up to two reads of each table it reads (step 5), more after a failed read, so if
     another account fills the socket table until those reads take more than 2 seconds, that
     request is closed unanswered, and reloading the page in the browser tries again. How
     large a table that takes depends on the computer and its load; the runs below show how
     close the measured runner came. The exact lookup, the default, is not affected. The
     sign-in never accepts a request whose owner is unknown. Measured runs are listed below;
     they do not prove that no load could ever stop a sign-in. The person's browser must run
     under the same computer account as the app.
   - **macOS:** no helper process carries the address on its command line.
   - **Windows:** other standard accounts cannot read another account's process arguments, so
     nothing changes there.
   - **On every platform:** programs running under the person's own account, and running the
     app as an administrator (root), are outside this protection.

   Verified so far:
   - unit tests on every platform with an injected account lookup and start page, including a
     slow lookup under a connection flood from another account, for `/start` and the callback;
   - the kernel answer and table parsing against fixed messages and rows, including rows for
     one connection that disagree or whose owner cannot be read, which are never trusted;
   - on Linux CI, both real lookups on a self-connection, over IPv4 and dual-stack;
   - on a Linux runner (Ubuntu 22.04, 4 CPUs) with two accounts, the real lookups and a
     stand-in browser: the other account got no byte back from `/start` or the callback, even
     with the exact `state`, over IPv4 and dual-stack, with either lookup. While the other
     account flooded the listener with connections, the browser's first request was answered
     in every trial with the exact lookup, within milliseconds, at every table size below;
   - the same two-account setup with the socket-table fallback forced, while the other account
     held listening sockets to grow the table and flooded the listener with connections. This
     is a probe run in CI, not a release gate, and it runs the listener as a debug test build,
     so each lookup is slower than in a release build. "Answered" is the browser's first
     request, timed from connecting to the answer, which includes waiting in the system's queue
     behind the other account's connections; the 2-second limit applies to the check alone.
     Two runs, each with the earlier shared reads and with this hand-over built side by side.
     In both, the stand-in browser connected over IPv4, so only the IPv4 table was read for it:

     | Table rows | Request | Earlier shared reads (run 1; run 2) | This hand-over (run 1; run 2) |
     | --- | --- | --- | --- |
     | ~20,000 | callback | 20 of 20, slowest 2.7 s; 19 of 20, slowest 3.1 s | 20 of 20, slowest 0.18 s; 20 of 20, slowest 0.31 s |
     | ~20,000 | `/start` | 20 of 20, slowest 2.8 s; 20 of 20, slowest 2.9 s | 20 of 20, slowest 0.18 s; 20 of 20, slowest 0.30 s |
     | ~100,000 | callback | 0 of 10 within 5 s, slowest 17 s; 0 of 10, slowest 16.5 s | 10 of 10, slowest 2.1 s; 10 of 10, slowest 1.0 s |
     | ~100,000 | one lookup, no load | 0.87 s; 0.92 s | 0.23 s; 0.29 s |

     In run 2 the browser connection's own check was also timed: at ~100,000 rows under load
     it took at most 0.63 s with this hand-over (17 s before, past the limit), and the rest of
     the answer time was the wait in the queue. Run 1 did not time the check on its own. On
     the same runner type, `cat` read the ~100,000-row table in 0.23 s, so most of the earlier
     lookup time was turning the whole table into text and splitting every row. In that table
     the established connections come after about 100,000 listening sockets, so a read cannot
     stop early at the connection; it looks for every waiting connection in one pass instead.
     A later run of the same setup, under a flood at least as heavy as in run 1, timed the
     check alone for an IPv4 and a dual-stack browser connection, 30 trials each; every first
     request was answered. With ~100,000 rows in the IPv4 table, the slowest check took 0.73 s
     over IPv4 and 0.76 s over dual-stack. With the IPv6 table, which a dual-stack connection
     is also looked up in, grown to ~100,000 rows as well, the slowest dual-stack check took
     1.43 s;
   - fake table reads of 50 ms, with 16 checks back to back for 10 seconds, on the same runner:
     in both runs, before this hand-over the slowest check waited the whole 10 s while about
     200 reads started; with it, the slowest waited 0.10 s, that is two reads;
   - unit tests with held fake reads: a check is decided by the first read that started after
     it asked, even while a later read runs; checks that ask during a read all share the next
     one, and only one read runs at a time; a read shared by this account's connection and
     another account's hands each the owner of its own row; a failed read decides nothing and
     its other checks take the next read; a read that panics holds up no other check; rows
     split across reads are parsed correctly. Also that exactly 16 checks run at once while
     later connections wait their turn, and that a failed accept is retried after a pause
     instead of ending the sign-in;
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
   `/workspaces` (the first workspace open now, `active` or `ready`) for display identity, stores the refresh token in the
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
  Keychain, Windows Credential Manager, Linux Secret Service) under the service named by the
  app identifier: `sh.dewee.desktop`, or `sh.dewee.desktop.beta` for beta. Each value is its own
  small entry, because Windows caps an entry at 2,560 bytes: `accounts` lists short account ids
  (24 hex characters of SHA-256 over issuer and user id) and the active one, `account:<id>`
  holds display identity (text clipped to 128 characters) and the console origin the server's
  check (`console_origin`) last named, for links the person opens (read at sign-in, at each app
  start and when switching to the account; a start's answer shows when the app next loads its
  session, and no usable answer keeps the last one), `refresh:<id>` the
  refresh token. A device keeps at most 20 accounts.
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
  idempotent refresh on the server would (requested upstream, shared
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
`{generation, session, secureStore, secureStoreEntry}`; `auth_session` returns the same shape.
`secureStore` is `keychain`, `credential-manager` or `secret-service`, so messages name the store
the person knows. `secureStoreEntry` is the service the entries are kept under (the app
identifier, see [Tokens](#tokens)), so the sign-out notice can name the entries to delete; it is
left out when the app keeps none (a demo build). A signed-out session may carry a `notice`:
`local-copy-pending`, `local-copy-kept`, `record-unreadable`, `record-unavailable` or
`ended-for-safety`; the sign-in screen explains it. The WebView applies a snapshot only when its
number is newer, sets the transport state first, then notifies the app's session observer. The
observer is the one session-end path: it runs the shell's session-end routine (device control
stops first when the account leaves), resets account state and opens the sign-in screen.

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
- Signing out a stored account that is not in use needs the store, to read its token; when the
  store cannot be read, `auth_sign_out` fails with `secure-store` and nothing is signed out.
  Otherwise the same deletion, tombstone and revoke apply, and `auth_sign_out` resolves with what
  is left on the device: `local-copy-pending`, `local-copy-kept`, or nothing when the copy was
  deleted. The active session is not touched, so it carries no notice; the WebView names the
  account in the same words instead.

Several accounts can be stored; one is active. Switching refreshes the chosen account first; a
stored account whose sign-in ended is removed.

## Managed server

An organization can preset the server Dewee Desktop signs in to. Only the native host reads the preset, once at start (`auth/managed.rs`), and only from a place a person cannot write. It never comes from the WebView, a URL, a deep link or a file the person picks.

| System | Where | Who can write it |
| --- | --- | --- |
| Windows | registry key `HKLM\SOFTWARE\Policies\Dewee\Desktop` (64-bit view) | Administrators (group policy). The per-user key under `HKCU` is never read. Value names ignore case, as in the registry. Only `REG_SZ` and `REG_DWORD` values are accepted; any other type (`REG_EXPAND_SZ`, `REG_MULTI_SZ`) makes the policy unusable |
| macOS | managed preferences for the app's identifier (`sh.dewee.desktop`, beta `sh.dewee.desktop.beta`), from a configuration profile | MDM. Only values the system reports as forced are read; a value set with `defaults` is ignored. The managed preferences files are also listed, for the device (`/Library/Managed Preferences/<app>.plist`) and for this account (`/Library/Managed Preferences/<account>/<app>.plist`), so a misspelt key there is reported |
| Linux | `/etc/dewee/desktop-policy.json`, a JSON object | Root. The file is refused if it is a symlink or larger than 64 KiB. It is also refused if it, `/etc/dewee` or `/etc` is not owned by root, or can be written by group or others |

The same settings are used everywhere:

| Setting | Type | Meaning |
| --- | --- | --- |
| `ServerOrigin` | text | The server's `https://` origin, with no path, user or spaces. It is read as accounts store it: the host in lower case (a Unicode name in its ASCII form), with `:443` dropped |
| `ServerCertificatePin` | text | 1 to 3 pins separated by `;`. Any one of them matching is enough, so a CA key can be rotated. Each pin is `sha256/` (one slash) and the base64 of the SHA-256 of a CA certificate's whole DER `SubjectPublicKeyInfo`. Pin a CA certificate the server sends in its chain, usually the issuing intermediate: a root the server does not send cannot be matched, and every connection would be refused. Applied only by a build with certificate pinning (see [Certificate pins](#certificate-pins)) |
| `AllowUserCertificateTrust` | true or false (1 or 0) | Whether a person may pin a server to its CA in the app. A pin only narrows what the system already trusts; nothing in the app adds trust. Default true. With false, pins the person set are not applied |
| `LockServer` | true or false (1 or 0) | With `ServerOrigin`, the device uses only that server. Default false |

**Making a pin** for a CA certificate in `ca.pem`:

```sh
printf 'sha256/%s\n' "$(openssl x509 -in ca.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64)"
```

This is not curl's `--pinnedpubkey` value. curl writes `sha256//` and pins the server's own key; a value starting `sha256//` is refused.

- **Locked.** The lock covers every session.
  - Discovery, sign-in and switching to an account fail with `managed-server` for any other server, before a browser opens.
  - At start, an active account on another server is not restored or refreshed, and the person starts at sign-in.
  - Accounts already on the device for other servers stay stored and listed. Each has **Sign out and remove** on the sign-in screen (after a confirmation): the host signs it out (`auth_sign_out`), revoking it on its server when that server answers and deleting the device's copy, or marking it for deletion when the secure store refuses. The app counts it removed, and discards what it kept for the account, only once the account is gone from the stored list; otherwise it says it is still on the device. When the store refused, it says so in the words of the sign-out notice, naming the account: with `local-copy-pending`, that the saved sign-in is deleted later and never signed back in; with `local-copy-kept`, that the account may be listed again after a restart, and to sign it out and remove it again once the store is unlocked. Focus stays on the button while the removal runs, then moves to the list heading; the outcome is announced. A removed account leaves the list at once, and the list reloads in place, so other rows, an open confirmation and focus on them stay; each account's removal keeps its state meanwhile. A list that fails to load closes an open confirmation, which never reopens by itself, and keeps any "Couldn't remove" line. When focus was in the list and what held it goes away (a row, a confirmation, or Try again once the list loads), it moves to the list heading.
- **Not usable.** A policy is present but cannot be used if it has:
  - an unknown setting;
  - a value of the wrong type or form;
  - `LockServer` or `ServerCertificatePin` without `ServerOrigin`;
  - or it cannot be read.

  Such a policy **fails closed**: the device is locked with no server it may use, so a typo never turns a lock off. The sign-in screen shows no server choice, only a message for the administrator: each problem, the source, and the path of the log file. Settings says the same. Stored accounts stay listed, their Switch is off, and each can be signed out and removed.
- **Log.** At start the host writes one line naming the source and what it set, or why it cannot be used. That start-up line never includes a pin; the certificate pin lines below name pin hashes, which are public values, and no WebView screen or command shows them (the native certificate windows do, so they can be compared). It goes to stderr and to `desktop.log` in the app's log folder, which a release build keeps. On macOS that folder is `~/Library/Logs/<app>`. On Windows it is `%LOCALAPPDATA%\<app>\logs`, and on Linux `~/.local/share/<app>/logs`. The file starts again after 64 KiB.
- **On screen.** The WebView reads what the host read through `auth_managed_server`. It only shows the policy; the host enforces it, and if that answer cannot be read, the screens show no preset while the host still refuses.
  - **Preset, not locked:** the sign-in screen selects the server (Dewee Cloud when the preset is this build's Dewee Cloud) and says "Set by your organization". The person can still choose another server.
  - **Locked:** the server choice and address field are gone, and the screen says the organization set the server. A refused sign-in or switch says which server the organization allows, not the general error. Stored accounts on other servers are marked, their Switch is off, and each can be signed out and removed.
  - **Restore skipped:** when the start did not restore an account because of the policy, the sign-in screen names that account's server and the allowed one, until a session exists in that run.
  - **Settings** names the preset server, whether it is locked, or that the policy cannot be used. When the policy sets a certificate pin this build does not apply, Settings and the sign-in screen also say the pin is not enforced by this version (see Certificate pins).
  - **Web and PWA** have no preset: the site's deployment sets the server, and the sign-in screen says so.
- **Removed.** When the policy is removed, the next start shows the normal server choice.
- **Verified so far.** In CI, each runner has the policy written in four ways, and the real reader reads each one:
  1. where a person can write it, which is not read;
  2. on Linux, also as a file anyone can write, which is refused;
  3. where only an administrator can write it, with two pins;
  4. with a misspelt setting, which is reported.

  On macOS, the runner writes the device's managed preferences file directly, as an installed profile leaves it; no profile is installed. The per-account managed preferences file has no runner evidence. These are runner results, not a managed device. Each source still has to be checked on a real managed device: a Windows group policy, a macOS configuration profile and a Linux root-owned file.

## Certificate pins

A pin narrows trust for one server origin: its chain must pass the operating system's verifier **and** run through a pinned CA that the server sends. Nothing in the app adds trust. The design is in [the design note](../plans/reports/261203-1530-design-tls-server-pin.md).

- **Built off for now.** The host applies pins only in a build with the Cargo feature `tls-pinning`, which stays off until its security review passes. A build without it applies no pin. If the organization's policy sets `ServerCertificatePin`, that build connects with the operating system's trust alone and says so: a line in the log, and a line under the organization's server on the sign-in screen and in Settings, "Your organization's certificate pin for this server is not enforced by this version of Dewee."
- **Every connection the app's host process makes to a pinned origin is pinned.** That covers discovery, the token exchange and refresh, revoke, every relay read and write, and the chat stream. Pinning an origin ends the chat stream, upload and download still open on its unpinned connections (their outcome is unknown, as for a lost connection); requests of 30 seconds or less finish. Each pinned origin gets its own TLS configuration and connection pool, so a TLS session set up without the pin is never resumed under it. All HTTP clients are built in one factory in `auth/api.rs`; a test in `tests/capabilities.rs` fails if a client is built anywhere else. Other origins keep the default clients. The Computer Use device broker opens its own relay socket. The host passes it pins for that socket, and sends them again when they change, and the broker checks them with the same code as the host, `crates/tls-pin` ([broker IPC](COMPUTER-USE.md#broker-ipc-pause-stop-one-grant-takeover-certificate-pins)). The server's relay ticket names the socket, and the socket is a connection made for that server: **a pinned server's pins apply to it wherever it is**, on another host or port too, and a plain `ws://` socket is then refused. So a deployment whose socket host uses a CA outside the pinned set is refused, not connected unpinned. A server that is not pinned leaves the socket the pins of its own origin, if it has any. If both are pinned, only a pin they share applies, and with none the socket is refused.
- **Mismatch.** A pinned origin whose chain does not run through a pinned CA is refused before any request is sent. Sign-in and switching fail with `certificate-changed`, which the sign-in screen explains with a **Review certificate** action, and a relay call fails with `UNAVAILABLE`, the `certificate_changed` relay code and `certificate_changed: true`, never `no_answer`. On a pinned origin, a certificate the operating system itself refuses is `certificate_untrusted` (`certificate_untrusted: true`) instead, and the warning says this computer does not trust it. While signed in, the app shows the warning with **Review certificate** above every screen until a later request reaches that server, the person removes their pin, or the account changes; closing the certificate window asks the server again. A server that is not pinned reads as no answer for a certificate the operating system refuses. The stored account is kept. If the pinned clients cannot be built, the origin is refused rather than left unpinned.
- **The browser leg.** The system browser makes its own connection, which the host cannot pin. Before it opens the browser for a pinned origin, the host makes an unauthenticated request to the origin through its pins. A mismatch, a certificate the operating system now refuses, or no answer stops sign-in, and the browser does not open. For any origin, when the server check gets no usable answer and the host sees no certificate of the server's, sign-in stops too. This shows only that the host reached the pinned CA a moment earlier; it does not bind what the browser later receives.
- **Precedence.**
  - The organization's pins for its `ServerOrigin` win. The person's pins for that server are not applied, and nothing in the app removes the organization's pins.
  - With `AllowUserCertificateTrust` false, or a policy that cannot be used, none of the person's pins are applied.
  - When the server's capability read reports `tls_server_trust` as `off`, the person's pins for that server are removed, and its connections are then checked by the operating system alone. An organization's pins stay. The `off` answer is remembered for that origin (in `tls-pins.json`) until a later read says otherwise: meanwhile no pin is offered or stored, the review window says why, and Settings says so instead of offering a review.
- **The person's pins** live in `tls-pins.json` in the app data folder, and only the host writes it. The file holds at most 20 origins, each with 1 to 3 pins, a CA subject and the time it was pinned, and at most 20 origins that reported the feature off. A file that cannot be read or is not valid applies none of its pins, and the log says so. Editing the file can remove pins, or add a CA the operating system already trusts to an origin's set, which widens that set; it can never add trust beyond the operating system's. Anything that can edit the file can also delete it, so it is not kept in the secure store.
- **Review certificate.** The sign-in screen (for a self-hosted server that was checked, or that was refused for its certificate) and Settings offer it. The WebView only asks (`server_trust_review`); the host looks at what the server presents with a verifier that records and then always refuses the handshake, so nothing is sent, and shows one native window:
  - **Not trusted by the operating system:** the server certificate's name and validity, the CA certificates it sent (key hash, name, validity) and how to have the CA installed by the system or device management. There is only Close. Sign-in to such a server stops with `certificate-untrusted` before the browser opens.
  - **Trusted, not pinned:** offers to require the highest CA the server sends on the leaf's path. Its default button is Don't pin; only Trust only this stores the pin, and Don't pin, Cancel, Escape and closing the window do not. A build without `tls-pinning`, a policy that disallows it, a server with the feature off, or one that sends no CA says so instead.
  - **Pinned**, or **changed:** explains. The mismatch window cannot remove the pin.
  - **A proxy answered:** through an `https://` system proxy the first handshake is the proxy's, so the window says so and shows no certificate.

  Certificate names come from the server: they are shown quoted, after the key, with control, format and filler characters dropped and spaces collapsed.
- **One pin from the app.** A server the person pinned is not pinned again until they remove the pin, so nothing in the app widens a set. Removing asks in a native window (`server_trust_remove`) whose default button is Keep; Keep, Cancel, Escape and closing it all keep the pin. The organization's pins are listed in Settings without Remove.
- **Web and PWA.** The browser owns trust. The sign-in screen says to ask the IT admin to install the organization's certificate; there is no bypass.
- **Log.** Each decision (applied, not applied and why, removed, sign-in stopped) is one line in `desktop.log`, naming the origin and the pin hashes (SHA-256 of a CA's public key, a public value). No line holds key material or a certificate, and pin hashes are shown only in the native certificate windows, never in the WebView or in a command's answer.

## Native commands

Each command is declared in `build.rs` and granted to the main webview in
`capabilities/default.json`. None returns a token, and there is no generic request command.

| Command | Purpose |
|---|---|
| `auth_session` | Current session snapshot |
| `auth_managed_server` | The organization's server policy read at start, read-only: `state` (`absent`, `set` with `server` and `locked`, or `invalid` with `source` and `problems`), `restoreSkipped`, `excludedAccounts`, the `log` path, and `pinNotEnforced` (true when the policy sets a certificate pin this build does not apply). Never a pin |
| `auth_discover` | Check a server (`origin`, `kind`) |
| `auth_begin` | Sign in through the browser (`origin`, `kind`, `locale`, `workspaceControls`: also ask for the `workspace_controls` scope, which the host does only when its own server check knows workspace search); `onWaiting` channel receives the expiry time |
| `server_trust_list`, `server_trust_review`, `server_trust_remove` | Pinned servers for Settings (no key hash), and requests to open the native review or removal window for a self-hosted `origin` (`locale` picks the language). The WebView cannot answer either window; see [Certificate pins](#certificate-pins) |
| `auth_cancel`, `auth_reopen` | Cancel or reopen the pending browser step |
| `auth_accounts`, `auth_switch`, `auth_sign_out` | Stored accounts. `auth_sign_out` resolves with `local-copy-pending`, `local-copy-kept` or null (see [Session changes](#session-changes)) |
| `auth_open_workspace` | Make one workspace (`workspaceId`) the account's own, leaving `from` (null to open a first one). The host reads the server's list again with its own session and stores the workspace with the account only when that list names it `active` or `ready`, the session is still the one the command started in, and the account still works in `from`. The new session is announced as usual. Refusals: `workspace_not_open`, `workspace_in_use`, or the session change |
| `client_workspaces`, `client_agents`, `client_capabilities`, `client_sessions` | Client API reads; optional `requestId`. `client_capabilities` is the workspace's advisory capability read |
| `client_history`, `client_abort` | Chat history (a read; optional `requestId`) and stop |
| `client_usage`, `client_usage_quota`, `client_usage_caps` | The usage group's reads (`GET …/usage`, `…/usage/quota`, `…/usage/caps`); optional `requestId`. `client_usage` takes `request: {workspaceId, from?, to?, groupBy?, agentId?}`: `from`/`to` a UTC date or RFC 3339 time (`^[0-9][0-9T:.+\-Z]{0,39}$`), `groupBy` one of `agent`, `provider`, `model`, `channel`, `agentId` `^[A-Za-z0-9-]{1,64}$`. A value outside these shapes is refused as `INVALID_REQUEST` before a request is sent; a field the request does not name is refused earlier, by the command's argument check (the IPC error, not a client error shape). The other two take only `workspaceId`. Caps are an owner-or-admin read; the server's 403 `forbidden` comes back as `PERMISSION_DENIED`. The sign-in asks for the `usage` scope, which the server grants only while its usage group is on |
| `client_computer_policy`, `client_computer_policy_write` | The workspace Computer Use policy (`GET` and `PUT …/computer/policy`), for the workspace owner or an admin, under `workspace_controls`. The read takes `workspaceId` and an optional `requestId`; the write takes `request: {workspaceId, change}`, checked in Rust under the rule of `packages/core/src/computer-policy.ts`, and is sent once. |
| `client_knowledge_documents`, `client_knowledge_document`, `client_knowledge_entities` | The knowledge group's reads (`GET …/knowledge/documents`, `…/knowledge/documents/{id}`, `…/knowledge/entities`); optional `requestId`. `client_knowledge_documents` takes `request: {workspaceId, filter?, limit?, cursor?}`: `filter` empty (every document), `shared`, `team` or `personal`, `limit` 1 to 100, `cursor` the server's opaque cursor (`^[A-Za-z0-9_-]{1,128}$`). `client_knowledge_document` takes `request: {workspaceId, documentId}`, `documentId` a UUID (sent as one path segment, never decoded). `client_knowledge_entities` takes `request: {workspaceId, query?, limit?}`: `query` at most 200 characters once trimmed, `limit` 1 to 500. A value outside these shapes is refused as `INVALID_REQUEST` before a request is sent; a field the request does not name, or a `limit` that is not a whole non-negative number, is refused earlier, by the command's argument check. A member the document read rule does not admit gets the server's 403 `forbidden` as `PERMISSION_DENIED`; a missing or hidden document is `NOT_FOUND`. The sign-in asks for the `knowledge` scope, which the server grants only while its knowledge group is on |
| `client_knowledge_search` | The knowledge search (`POST …/knowledge/search`), a read the server takes as a POST; optional `requestId`, which cancels it like a read. Takes `request: {workspaceId, query, limit?}`. The host sends `{query, limit?}` with `query` trimmed as ECMAScript trims (U+FEFF and the line separators stripped, U+0085 kept): not empty and at most 500 characters after trimming, and `{query, limit?}` as sent (untrimmed) at most 8 KiB, as the web Worker requires. `limit` is 1 to 50 when sent; an explicit `null` is told apart from an absent `limit` and refused. A value outside these shapes is `INVALID_REQUEST` before a request is sent; a field the request does not name, a missing or non-string `query`, or a `limit` that is not a whole non-negative number is refused earlier, by the command's argument check. The search is sent once: only a 401 sends it again, with a fresh token, as the same account. Refusals are the server's, as for the other knowledge reads; a rate limit is `RATE_LIMITED` with its `retryAfterMs` |
| `client_workspace_search` | The workspace search (`POST …/search`), a read the server takes as a POST; optional `requestId`, which cancels it like a read. Takes `request: {workspaceId, q, scopes?, limit?, cursor?}`. The host builds the body again by the rule of `packages/core/src/workspace-search.ts`: `q` trimmed as ECMAScript trims, 2 to 200 characters; `scopes` a non-empty list of `knowledge`, `tasks`, `team_tasks` and `agents` with no repeat, sent in that order; `limit` 1 to 50; `cursor` at most 512 UTF-16 units and only with exactly one scope; an explicit `null` refused; the body as sent at most 8 KiB. A value outside these shapes is `INVALID_REQUEST` before a request is sent; a field the request does not name is refused earlier, by the command's argument check. The search is sent once: only a 401 sends it again, with a fresh token, as the same account. A rate limit is `RATE_LIMITED` with its `retryAfterMs`. The sign-in asks for the `search` scope only when the server's `/meta` reports `supports.workspace_search`, since a server that does not know the scope refuses the sign-in; an account signed in before needs a new sign-in to search |
| `client_activity`, `client_connectors`, `client_connector`, `client_installed` | The activity and connectors groups' reads (`GET …/activity`, `…/connectors`, `…/connectors/{id}`, `…/installed`); optional `requestId`. `client_activity` takes `request: {workspaceId, from?, to?, outcome?, actor?, action?, cursor?, limit?}`: `from`/`to` a UTC date or RFC 3339 time of at most 40 characters, `from` not after `to` at whole seconds; `outcome` `succeeded`, `failed`, `denied` or `unknown`; `actor` 1 to 128 characters with no control character and not only whitespace; `action` `^[A-Za-z0-9_.:-]{1,128}$`; `cursor` `^[A-Za-z0-9_-]{1,200}$`; `limit` 1 to 100. `client_connectors` takes only `workspaceId`; `client_connector` takes `request: {workspaceId, connectorId}`, `connectorId` `mcp_<uuid>` or `channel_<uuid>`; `client_installed` takes `request: {workspaceId, kind}`, `kind` `skill` or `package`. A value outside these shapes is refused as `INVALID_REQUEST` before a request is sent; a field the request does not name is refused earlier, by the command's argument check. The server's 403 `forbidden` (the observability or integrations permission, or per installed kind the skills or packages permission) comes back as `PERMISSION_DENIED` with its `relay_code`. Reconnecting is `client_connector_reconnect`, below. The sign-in asks for the `activity` and `connectors` scopes, which the server grants only while each group is on |
| `client_connector_reconnect` | The connector reconnect (`POST …/connectors/{id}/reconnect`), a side effect: no `requestId`, so it cannot be cancelled once sent. Takes `request: {workspaceId, connectorId, idempotencyKey}`: `connectorId` `mcp_<uuid>` or `channel_<uuid>`, `idempotencyKey` a UUID made by the app when the person confirms, both never trimmed (a value outside these shapes is `INVALID_REQUEST` before a request is sent; a field the request does not name, or a missing one, is refused earlier, by the command's argument check). The host sends `{}` with that `Idempotency-Key` header, once: only a 401 sends it again, with a fresh token, as the same account and under the same key. It answers `{handoff_url, expires_at}` built again, and only when `handoff_url` is an absolute https URL with no user info on the host and port of the server the account signed in to, or exactly on the `console_origin` that server's check advertises (`GET /api/client/v1/meta`, read with no token, through the issuer's pinned connection, within 5 s and 16 KiB, and only for a well-formed link off the sign-in origin, before the account is checked again; `null`, absent, a 404, a page or a malformed value means the sign-in origin only, and a check without a usable answer is `INTERNAL`, an unknown outcome) (`reconnect_handoff`, the rule `packages/core/src/connector-reconnect.ts` states for the web Worker); any other link is `UNAVAILABLE` with `relay_code` `handoff_refused`. The app opens the link through `open_external`. The server admits only a workspace owner or admin: anyone else gets its 403 `forbidden` as `PERMISSION_DENIED`. A channel or a server without OAuth is `INVALID_REQUEST`, a missing connector `NOT_FOUND`, the group switched off `NOT_IMPLEMENTED`, a rate limit `RATE_LIMITED` with its `retryAfterMs`; no answer or a server failure is `INTERNAL` (the outcome is unknown) |
| `client_approvals` | The work group's approvals (`GET …/approvals?scope=&status=&limit=`); optional `requestId`. `scope` is `workspace` (a decider's read) or `mine`; the app reads `workspace` first and `mine` when the server answers `workspace_approvals_forbidden`. Optional `status` is `pending` (the default, at most 100), `approved`, `denied` or `expired`; any other value is refused before sending. A decided status is always sent as `scope=mine` with at most 20, whatever scope was asked, so a requester's recent outcomes never read another person's approval or decision reason |
| `client_approval_decide` | Approve or deny one approval (`POST …/approvals/{id}/approve\|deny`), a side effect: no `requestId`. Takes `request: {workspaceId, approvalId, decision, commandHash?, approvalType?, reason?, idempotencyKey}`, `approvalId` the approval's row id when the app has one, and a chat card's external id only when no row id is known (`^[A-Za-z0-9._:-]{1,100}$`, never dots only); the host sends `{command_hash, reason?}` (a deny needs a reason, at most 1000 characters once trimmed) under the `Idempotency-Key`, never `confirm_unknown_outcome`. A workflow approval (`approvalType` `workflow_node` or `workflow_publish`), which the server serves without a hash, is sent as `{reason?}`: the type is checked, never forwarded. Params the host refuses itself carry the `not_sent` relay code, so the app says nothing was sent. A 409 `approval_conflict` or `approval_expired` is `FAILED_PRECONDITION` and keeps its `details.reason` code |
| `client_work_tasks`, `client_work_task`, `client_teams`, `client_team_tasks`, `client_team_task`, `client_run_timeline` | The person's own tasks (`GET …/tasks?mine=true&limit=100`, `…/tasks/{uuid}`), team task reads (`…/teams`, `…/teams/{uuid}/tasks?filter=all&limit=100`, `…/teams/{uuid}/tasks/{uuid}`; team management only) and one run's steps (`…/runs/{run_id}/timeline?limit=`, `limit` 1 to 499); optional `requestId`. |
| `client_work_task_stop`, `client_team_task_review` | Stop the person's own task (`POST …/tasks/{uuid}/stop`, body always `{}`) and decide a team task in review (`POST …/teams/{uuid}/tasks/{uuid}/approve\|reject`), side effects sent once with the person's `idempotencyKey`; no `requestId`. The review takes `request: {workspaceId, teamId, taskId, decision, text?, idempotencyKey}`; `text` (trimmed, at most 2,000 characters, left out when empty) is sent as `comment` to approve or `reason` to reject. A 409 `action_closed` is handed on as `FAILED_PRECONDITION` with its known reason and the server's task in `details.task` |
| `client_interactions`, `client_interaction`, `client_interaction_resolve` | The open interaction cases of one shown kind (`GET …/interactions?kind={kind}&state=pending&limit=100`, `kind` approval or consultation; a takeover is refused before sending), one case (`…/interactions/{uuid}`) and its decision (`POST …/interactions/{uuid}/resolve`, a side effect sent once with the person's `idempotencyKey` and a body rebuilt from `decision`, `expectedActionHash` and, to respond only, `response`; no `requestId`). A 409 `interaction_conflict` is handed on as `FAILED_PRECONDITION` with its known reason and the server's case in `details.case`; ask-more, cancel, release and takeover are not relayed |
| `client_trace` | The activity group's trace detail (`GET …/traces/{id}`); optional `requestId`. Takes `request: {workspaceId, traceId}`, `traceId` a UUID in any case, sent as one path segment and never trimmed (a value with whitespace or a byte-order mark around it is refused as `INVALID_REQUEST` before a request is sent); a field the request does not name is refused earlier, by the command's argument check. The server's 403 `forbidden` (the Traces surface rule) comes back as `PERMISSION_DENIED`, a trace that does not exist or is not this member's as `NOT_FOUND` with `relay_code` `not_found`, and the group switched off as `NOT_IMPLEMENTED` with `client_unavailable`. It needs only the `activity` scope |
| `client_devices`, `client_device_grants` | The devices group's reads (`GET …/devices`, `GET …/devices/grants`), the signed-in person's own devices and the active grants on them; optional `requestId`. No query |
| `client_device_revoke`, `client_device_grant_revoke` | End one device's enrolment (`POST …/devices/{device_id}/revoke`) or one grant (`POST …/devices/grants/{grant_id}/revoke`). The device or grant id and the `idempotencyKey` must each be a UUID, never trimmed, checked before a request is sent. The body is `{}` and the key goes in `Idempotency-Key`. Side effects: never sent again on an unknown outcome |
| `client_devboxes`, `client_devbox_tasks` | The DevBox reads (`GET …/devboxes`, `GET …/devboxes/{devbox_id}/tasks`): the boxes this person may read, and one box's recent tasks; optional `requestId`. No query. The DevBox id must be a UUID, never trimmed, checked before a request is sent. They need the `devbox` scope, which sign-in asks for only when the host's own server check reports `supports.devbox` as `true` |
| `client_devbox_control` | Wakes a DevBox, puts it to sleep or stops it (`POST …/devboxes/{devbox_id}/wake\|sleep\|stop`). Takes the workspace, the DevBox id (a UUID), the action, the revision the person saw and, for sleep and stop only, `interruptTasks`. Sent once: a 401 renews the token and answers `devbox_not_repeated` (`devbox_not_done` when it cannot be renewed for the same account), and a redirect is not followed. An action that never left the device, because the sign-in could not be renewed first or no connection was made, answers `not_sent`. It waits up to 110 seconds; without a usable answer it reports `no_answer` or `unexpected_answer`, and the result is unknown. It needs the `devbox_control` scope, which sign-in asks for only when the server check reports `supports.devbox` and `supports.devbox_control` as `true` |
| `client_setup_actions` | The setup cards of one conversation (`GET …/actions`); optional `requestId`. Takes `request: {workspaceId, sessionKey, status?}`; `status` is `pending` or absent. It needs the `actions` scope, which sign-in asks for only when the host's own server check reports `supports.setup_actions` as `true` |
| `client_setup_action_respond` | Answer one setup card (`POST …/actions/{action_id}/respond`). Takes `request: {workspaceId, actionId, response}`: the id must be a UUID, and `response` (at most 8 KiB) is rebuilt from the fields an answer can have (`selected`, `free_text`, `decision`, `files`); any other field is refused before a request is sent. A side effect: never sent again on an unknown outcome. The server's 409 `console_required` carries its `console_url` as the error's details, which the app checks before it opens anything |
| `client_agent_change` | Creates an agent (`POST …/agents`) or changes its tool rules (`POST …/agents/{agent_id}/tools`). Takes `request: {workspaceId, agentId?, body, idempotencyKey}`: no `agentId` creates one. The key is a UUID and `body` is rebuilt by the rule of `packages/core/src/agent-change-routes.ts`; any other field is refused before a request is sent. A side effect: only a 401 sends it again, under the same key. A 202 `{approval}` means nothing changed yet; the same body with `approval_id`, under the same key, carries it out. It needs the `agents` scope, which sign-in asks for only when the server check reports `supports.setup_actions` as a boolean |
| `client_stream` | Send a chat turn; events arrive on the `onEvent` channel, then the end marker `dewee-host.stream-end`. Its `media` names files uploaded for it (at most 10) |
| `client_upload` | Upload one chat file. The raw body is the file's bytes (1 byte to 10 MiB), never a path; the `x-dewee-upload` header carries `workspace`, `name`, `request` (its id for `client_cancel`) and `progress` (a channel that receives `{sent, total}`), and optionally `type`, the file's media type (when missing or malformed the host guesses one from the name, else `application/octet-stream`). An empty body with the header `probe` sends nothing and answers `{raw: true}`: the WebView asks it before its first upload, so a file is never serialized into JSON where raw bodies do not reach the host. A failed probe is asked again on the next upload; only a yes is kept |
| `client_cancel` | Cancel the read (or upload) sent with `requestId`, or the next one under it |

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
| 5xx | `UNAVAILABLE` for reads, `INTERNAL` for a chat turn or stop |
| No answer at all (no connection, TLS failure, a timeout before the status line, or a reset before it). A timeout while the body is arriving is an unexpected answer | As 5xx, with `details.relay_code` `no_answer`; the WebView turns it into a `NoAnswerError` |
| Refused by the server's certificate pin, before any request was sent | `UNAVAILABLE`, with `details.relay_code` `certificate_changed` and `details.certificate_changed`; the WebView shows the certificate warning |
| A pinned origin's certificate refused by the operating system, before any request was sent | `UNAVAILABLE`, with `details.relay_code` `certificate_untrusted` and `details.certificate_untrusted`; the WebView shows the certificate warning |
| A success status whose body could not be read (not JSON, too large, broken off, or a chat stream cut off or not valid) | As 5xx, with `details.relay_code` `unexpected_answer`; the WebView turns it into the `unexpected-answer` client error, as the web client does |
| A read the WebView cancelled (see below) | `CANCELLED` (`details.relay_code` `cancelled`). The WebView has already rejected the read with an `AbortError`, so nothing shows it; `classifyError` reads it as `unknown` and never retryable |

`details.relay_code` keeps the server's code. A string rejection from the IPC layer itself (a
command the WebView may not call, arguments it does not accept, an unknown command) is not a
missing answer: it reaches the app as a plain `RpcError` without a code, not retryable.

A read whose caller stops waiting (its `RequestOptions.signal` aborts: a time limit, the person
left the screen, Try again) rejects at once with an `AbortError`, and the WebView sends
`client_cancel` with the read's random `requestId`. The host drops the read's request to the
client API, which ends it (over HTTP/1.1 its connection closes; over HTTP/2 its stream is
reset), so repeated Try again on a server that never answers does not pile up open requests. A
token refresh the read started is never dropped: losing a rotated refresh answer would end the
sign-in. A cancel can reach the host before its read; the host keeps the last 64 such cancels,
and the read under that id is then never sent, though it may first finish a token refresh it
needs (up to the 30-second request limit). Side effects (a stop, a chat turn) never take a
signal or an id, because one that was sent cannot be withdrawn.

Besides `dewee://session`, the host sends the main window one other event, `dewee://menu`,
for an app menu item the WebView carries out. Its payload is a fixed action name, never a
path: today only `"settings"`, from Settings… (Cmd+,) in the macOS app menu. The WebView
(`apps/desktop/src/app-menu.ts`) follows only the actions it knows and opens their screen
through its router, so a conversation with unsent work asks first. A build that refused to
start never sends it, and its menu never shows the hidden window again.

## Demo builds

Development (`tauri dev`) and any build with `VITE_DEWEE_DEMO=1` in the build environment (the
CI end-to-end checks) show labelled sample data. Their host keeps no session: it never
restores, refreshes or uses a stored sign-in. `auth_session` answers signed out, sign-in
commands fail with `not-offered`, and relay commands fail with `NOT_IMPLEMENTED`. Release
builds, stable and beta, are never demo builds.

## Stable and beta builds

Both are fixed when they are built; nothing at run time changes either.

- **Dewee Cloud target.** `VITE_DEWEE_CLOUD_ISSUER` in the build environment names the issuer
  Dewee Cloud signs in to. The host reads it at compile time (`auth/issuer.rs`, through
  `option_env!`), and so does the WebView (`sign-in-flow.ts`, through Vite), for what it
  shows. The host decides: it ignores the address the WebView sends for Dewee Cloud.
  - Unset or empty means production, the stable build.
  - The beta build takes the staging issuer from the repository variable
    `DEWEE_STAGING_ISSUER` in `release.yml`. A beta release stops before building when that
    variable is unset, is not in the form below, or names the production issuer.
  - A value that is not a lowercase `https://` origin with no port, path or trailing slash
    fails the compile (a constant assertion in `auth/issuer.rs`).
- **Identity.** The beta build adds the config overlay `src-tauri/tauri.beta.conf.json`. It
  changes only the identifier (`sh.dewee.desktop.beta`), the product name (`Dewee Beta`) and
  the binary name. With them, beta has its own:
  - secure-store entries, data folder, WebView profile and single-instance lock (identifier);
  - install folder, uninstall entry and macOS app name (product name);
  - binary on Linux (binary name).

  So beta installs beside stable and never reads stable's sign-in. The window title is the
  product name, so the two windows read "Dewee" and "Dewee Beta".
- **Both halves or neither.** At start, the host refuses to run when the stable identity was
  built for a staging target, or the beta identity for production. It starts with no session,
  hides the window, says in a message box that this copy was built for a different Dewee Cloud,
  and closes when the message is dismissed. Any other start failure (setting up the HTTP
  client, say) ends the same way, with a message that the app could not start.
- **No `alert` or `confirm` in the WebView.** The message box comes from
  `tauri-plugin-dialog`, used from Rust only. The plugin also replaces the WebView's
  `window.alert` and `window.confirm` with calls into its commands, which no capability grants,
  so both fail (and that `confirm` returns a promise, which is always truthy). WebView code uses
  the app's own dialogs.
- **Existing beta installs.** Beta builds before this change were demo builds under the stable
  identifier. They do not update in place: the app has no updater, and the new beta installs
  as a separate app (on Windows, a separate install folder). People sign in to beta once. The
  old demo install can be uninstalled; it holds no sign-in.
- **macOS.** Beta is signed with the stable Developer ID once the six `APPLE_*` repository
  secrets are set ([#297](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/297)).
  Until then beta is not signed, so the Keychain may ask for access to the beta's entries after
  each new build.

## Chat in the app

While someone is signed in, the desktop transport serves `agents.list`, `sessions.list`,
`chat.history`, `chat.send` and `chat.abort` over these commands, and the `chat`, `agents` and
`sessions` features are on. Signed out, they are gated and every request answers
`UNAUTHENTICATED` without reaching the host. Answers are translated to the shapes the web
transport returns (`@dewee/core` `client-relay`), so the shared screens read both alike.

- Requests go only to the account's workspace, which is the one the app shows: the host picks it
  at sign-in and names it in the session. When the account has none (none was open at sign-in, or
  a stored account from before one opened), the app reads the list and has the host open the
  first one listed as open now (`active` or `ready`, as on the web) with `auth_open_workspace`; one
  still being set up is not. With none open, a read fails as `no-workspace` and can be retried. A
  send or stop whose account changed while that list was read sends nothing and fails as
  `ACCOUNT_CHANGED`.
- The host stores the opened workspace with the account, so the next start opens the same one. It
  is the only place that does: the app keeps none of its own. When the secure store refuses the
  write, the workspace stays for this run and the next start has the one stored before: the earlier
  workspace after a replacement, or none, and then one is opened the same way.
- When the list says the account's workspace is suspended or not set up, also at the start, the
  app stays in it and asks nothing for it. The no-workspace notice names it and offers each open
  one; only the person's choice leaves it, and once it is active again the person is back in it. A
  capability read refused as `workspace_inactive` has the list read at once; if that fails too, the
  refusal stays the reason shown. A send made in one
  workspace never goes to another. A workspace the list leaves out, or lists with a status this app
  does not know, stays in use, and the server decides.
- The host passes the list on unchanged, so the app can name a workspace that cannot be opened
  (the no-workspace notice in [Architecture](ARCHITECTURE.md)). One read of the list serves
  everyone who asks meanwhile, so the notice and the capability map cannot disagree. The
  workspace menu and the offers work as on the web (`connectWorkspaces`): the person's choice is an
  `auth_open_workspace` that names the workspace they leave, so they can also go back to one they
  left while it was suspended. The host changes nothing when that command fails, so every failure
  reads as a refusal and the person stays where they are.
- The host may take longer to open a workspace than the shell waits for a switch (15 s). The open
  commands run one at a time, and `confirmWorkspace` reads the host's session only once none runs
  any more, so changes stay paused until the real answer. A switch that finishes late is announced
  ("The switch to X finished after all"); a second choice made meanwhile is then refused, because
  it named the workspace before that one. When the last choice is refused after those 15 s, the
  person is told so once the workspace is confirmed, as after a refusal in time. The wait ends with a sign-out or an account change, and
  after 150 s for a command whose answer was lost; then the host's session decides.
- A `chat.send` without `sessionKey` starts a new conversation: the stream request omits
  `session_key`, the server makes the conversation and names it in `chat.started`, and the send
  resolves with that `sessionKey`. The web transport does the same.
- History pages as on the web: the newest 200 entries, then older pages by log position
  (`before`) and everything since a kept position (`since`), through the same `client-relay`
  code. The conversation list pages 50 at a time by offset, up to offset 100,000 (the most the
  host passes on). A position the app never handed out is refused before anything reaches the
  host.
- A chat turn resolves once its first frame came (the run started) and delivers every frame on
  the `agent` channel. A first frame `chat.error` refuses the message. No answer before any frame
  leaves the outcome unknown (`INTERNAL`, `no_answer`), and the turn is never resent. A turn the
  server ended before it started fails as `closed-early`; one cut off after it started reports
  `run.failed` ("The answer was interrupted").
- The host sends `dewee-host.stream-end` on the channel after a turn's last frame, and drops any
  server frame of that name. Channel messages keep their order, but the command's answer may
  reach the WebView first, so a turn settles only once the marker came (or 1 second after the
  command settled, if it never does). Nothing that arrives after a turn settled is delivered.
- A session change stops every running turn: nothing more of it is delivered. When the host ends
  a turn with `ACCOUNT_CHANGED` or `UNAUTHENTICATED`, the app asks the host for the session: if it
  changed, the turn says nothing more; if not (the host only published the same account again),
  the turn reports `run.failed` ("The answer was interrupted"). A turn cut off before it started
  fails with that code.
- Stop (`chat.abort`) and send take no caller signal. Reads take it and cancel the host request.

## Not yet

- Every feature other than chat, agents and conversations stays gated, and their Gateway RPC
  requests answer `NOT_IMPLEMENTED`.
- Linux needs a running Secret Service (GNOME Keyring, KWallet); without it sign-in is refused.
