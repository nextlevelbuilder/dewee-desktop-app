# Dewee Chat web Worker

One Cloudflare Worker per environment serves the Dewee Chat web/PWA build (`apps/web/dist`) and
its server-side BFF under `/bff/*`. The BFF is the confidential first-party client
`dewee-chat-web` of the Dewee first-party client contract (upstream nextlevelbuilder/dewee#3228,
relay under `/api/client/v1`). The contract is proposed upstream and not enabled anywhere yet.

| Environment | Worker | Hostname | Deployed by |
| --- | --- | --- | --- |
| staging | `dewee-chat-web-staging` | `staging.chat.dewee.sh` | every beta release from `dev` |
| production | `dewee-chat-web` | `chat.dewee.sh` | stable releases from `main`, after the owner approves the release |

The top level of `wrangler.jsonc` is for local `wrangler dev` only. Always deploy with `--env`.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /bff/session` | Whether sign-in is offered, the signed-in display identity and the CSRF token. Never a token. |
| `GET /bff/auth/login?return_to=/path` | Starts Authorization Code + PKCE (S256) with a fresh `state`, bound to this browser by a short-lived `__Host-dewee_login` cookie. |
| `GET /bff/auth/callback` | The exact registered redirect URI. Checks the login cookie and `state`, exchanges the code with the client secret and opens a session. |
| `POST /bff/auth/logout` | Revokes the sign-in upstream, deletes the session and clears the cookies. |
| `GET /bff/api/me`, `GET /bff/api/workspaces[?fresh=1]` | Relay. A workspace list with no open workspace is reused for 45 seconds per session; `fresh=1` (explicit retry) reads the upstream again. |
| `GET /bff/api/workspaces/{id}/agents`, `GET …/sessions?agent_key=&limit=&offset=` | Relay. |
| `POST /bff/api/workspaces/{id}/chat/history`, `…/chat/stream` (SSE), `…/chat/abort` | Relay. |

Everything else under `/bff/` answers 404 and never falls back to the app page. The relay is a fixed
operation table: it builds each upstream path itself, validates every body key, value and query
parameter, and forwards only the bearer token and the validated JSON. It never forwards the
browser's `Origin`, cookies or headers.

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
- **CSRF.** Every state-changing request needs:
  - an `Origin` exactly equal to `APP_ORIGIN`;
  - no cross-site `Sec-Fetch-Site`;
  - an `x-dewee-csrf` header equal to both the CSRF cookie and the token stored in the session.

  Reads refuse a cross-site `Sec-Fetch-Site`. The page gets the token from `/bff/session`, and the
  Worker sends no CORS headers.
- **Session lifecycle.**
  - A new session id is minted at sign-in, and a previous session in the same browser is signed
    out.
  - Sign-in returns only to a same-origin app path.
- **Sign-in rate limits.** Two Workers rate limiting bindings run before a sign-in creates or
  reads a Durable Object:
  - `AUTH_IP_LIMIT`: 20 sign-in starts and callbacks per client address per 60 seconds;
  - `AUTH_PENDING_LIMIT`: 5 callbacks per pending sign-in cookie per 60 seconds.

  Over the limit, or when the limiter cannot answer, the request is refused (fail closed) with a
  redirect to `/login?sign_in=rate_limited` and `Retry-After: 60`. The limits are per Cloudflare
  location and approximate, a guard against floods rather than an exact quota. Each environment
  has its own `namespace_id`; they must not be reused by another Worker in the account.
- **Workspace list cache.** A list that names no open workspace is kept in the session's Durable
  Object for 45 seconds, so a member without one does not send every app request upstream. It is
  dropped at sign-in, on every token refresh and on `?fresh=1`, and never outlives the session.
- **Sign-in failure reasons** live in `src/sign-in-reasons.ts`, which the web app imports
  (`@dewee/web-worker/sign-in-reasons`), so the redirect and the app's copy share one list.
- **Errors.** A refused access token triggers one compare-and-swap refresh and one retry. If the
  refresh is refused, the session ends with `401 session_ended` and the cookies are cleared.
  Upstream error envelopes, including `membership_suspended` and `client_unavailable`, pass
  through unchanged. A plain upstream 404 (client API switched off) becomes
  `client_api_unavailable`.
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
| `DEWEE_CHAT_SIGN_IN_ENABLED` | var (`wrangler.jsonc`) | Exactly `1` offers sign-in. Ships `0` (dark) in every environment. |
| `DEWEE_ISSUER` | secret | The Dewee issuer origin of the environment. Not committed. |
| `DEWEE_CHAT_WEB_CLIENT_SECRET` | secret | The confidential client secret (`dcs_` + 43 characters), issued by the Dewee operator. |

Sign-in is offered only while all three are set: the variable is `1`, the issuer is an `https`
origin, and the secret has the expected shape. Otherwise `/bff/session` reports `unavailable`, the
relay answers 503, and the app explains that sign-in is not available.

### Turning sign-in on (staging first, after the upstream contract is enabled there)

```sh
cd apps/web-worker
pnpm exec wrangler secret put DEWEE_ISSUER --env staging
pnpm exec wrangler secret put DEWEE_CHAT_WEB_CLIENT_SECRET --env staging
```

Then set `DEWEE_CHAT_SIGN_IN_ENABLED` to `"1"` for `env.staging` in a reviewed pull request. The
next beta release deploys it. The upstream registers the redirect
`https://staging.chat.dewee.sh/bff/auth/callback` for this client.

**Kill switch.** `pnpm exec wrangler secret delete DEWEE_CHAT_WEB_CLIENT_SECRET --env <env>` takes
effect at once: no new sign-in, refresh or relay call. The upstream flags stay the authority.

## Deploying

The release workflow deploys after the web build:

- `wrangler deploy --env staging` on beta releases;
- `--env production` on stable releases from `main`.

It uses the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. A failed deploy
fails the `web` job, so the release stays a draft.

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
  online, and on Try again.
- **Sign-in outcome.** A failed browser step returns to `/login?sign_in=<reason>` with one of
  `denied`, `failed`, `expired`, `unavailable` or `rate_limited`. The app reads the value once,
  removes it from the address, and shows human English or Vietnamese copy; anything else is
  ignored.
- **Session ended.** When a request finds the session gone without the user signing out (for
  example after a lost refresh answer, which the upstream treats as a replay), the app asks to sign
  in again and returns to the same page afterwards.
- **Workspaces.** The shell's workspace menu lists every workspace the member can open and switches
  through the adapter, which reads membership again first (`?fresh=1`). A refusal keeps the current
  workspace; any other failure keeps the shell's hold on side effects until the adapter has read the
  list again and confirmed the active workspace (retried with backoff). The last choice is
  remembered per server and person. A slow workspace list does not hold up the first screen.
- **No open workspace.** A screen that finds no open workspace offers Try again. Pressing it reads
  the list with `?fresh=1` (the press is recognised by the browser's user activation), so a
  workspace that has just been set up opens at once. Automatic reads and retries take the BFF's
  45-second cached answer, except within the browser's few-second activation window after any
  press, and in a browser without the User Activation API, where every read is fresh. A list that cannot be read is reported as that failure, not as "no
  workspace".

## Known limits

- Several things wait on upstream follow-ups:
  - starting a brand-new conversation: the relay has no route to create an empty conversation
    (nextlevelbuilder/dewee#3376). The web app shows it as not available yet;
  - a lost refresh answer ends the sign-in (nextlevelbuilder/dewee#3377 proposes a grace window or
    idempotent refresh);
  - run status;
  - setup-card actions (`ui_action` frames are not shown).
