/**
 * Request routing for the Dewee Chat web Worker: `/bff/*` is the server-side BFF of the
 * confidential `dewee-chat-web` client, everything else is the static web/PWA build. A
 * request for the mini-app view sandbox origin (`DEWEE_CHAT_APP_VIEW_ORIGIN`), told apart
 * by its exact origin, gets only the view proxy (`app-view.ts`), never the app or the BFF.
 *
 * Browser credentials are only the `__Host-` session cookie (Secure, HttpOnly,
 * SameSite=Lax) and the CSRF pair. Tokens and the client secret never leave the Worker
 * and its Durable Objects, and no log line ever contains one.
 */

import { AGENTS_SCOPE, serverKnowsAgentsScope } from "@dewee/core/agent-change-routes";
import { attachmentDisposition, dispositionFileName, MAX_FILE_BYTES, servedFileType } from "@dewee/core/chat-file";
import { COMPUTER_POLICY_SCOPE, serverKnowsComputerPolicyScope } from "@dewee/core/computer-policy";
import { consoleOriginOf, needsConsoleOrigin, reconnectHandoff } from "@dewee/core/connector-reconnect";
import {
  DEVBOX_ACTION_TIMEOUT_MS,
  DEVBOX_NOT_REPEATED,
  DEVBOX_REFUSAL_MAX,
  DEVBOX_RESULT_UNKNOWN,
  DEVBOX_RUNTIME_UNAVAILABLE,
  DEVBOX_UNAVAILABLE_REASONS,
  serverKnowsDevboxControlScope,
  serverKnowsDevboxScope,
} from "@dewee/core/devbox-routes";
import { KNOWLEDGE_WRITE_SCOPE, serverKnowsKnowledgeWriteScope } from "@dewee/core/knowledge-add";
import { SETUP_ACTIONS_SCOPE, serverKnowsActionsScope } from "@dewee/core/setup-action-routes";
import { serverKnowsUsageWriteScope, USAGE_WRITE_SCOPE } from "@dewee/core/usage-cap-routes";
import { readWorkspaceListing } from "@dewee/core/workspace-list";
import { serverKnowsSearchScope } from "@dewee/core/workspace-search";
import { ACCOUNT_CHANGED_CODE, ACCOUNT_HEADER, accountHeaderValue, CLIENT_OUTDATED_CODE } from "./account-header";
import { refuseAppView, serveAppView } from "./app-view";
import { type AssetFetcher, applySecurityHeaders, serveAsset } from "./assets";
import { type BffConfig, issuerKind, resolveConfig, type WorkerVars } from "./config";
import {
  CSRF_COOKIE,
  CSRF_HEADER,
  clearSessionCookies,
  csrfCookie,
  errorResponse,
  jsonResponse,
  LOGIN_COOKIE,
  OPAQUE_ID,
  randomToken,
  readCookies,
  redirect,
  SESSION_COOKIE,
  safeEqual,
  serializeCookie,
  sessionCookie,
  withCookies,
} from "./http";
import type { IssuerReadiness } from "./issuer-readiness";
import {
  authorizeUrl,
  CLIENT_API,
  createTokenClient,
  DEVBOX_SCOPE,
  DEVBOX_SCOPE_WITH_CONTROL,
  loggableCode,
  pkceChallenge,
  redirectUriFor,
  SCOPE,
  SCOPE_WITH_DEVICES_AND_SEARCH,
  SCOPE_WITH_WORKSPACE_CONTROLS,
  type TokenClient,
  WORKSPACE_CONTROLS_PARAM,
} from "./oauth";
import { type CountedUpload, countedUpload, type RelayOperation, resolveOperation } from "./relay";
import { safeReturnPath } from "./return-path";
import { readMeta } from "./server-check";
import type { SessionApi, SessionView } from "./session-store";
import { SIGN_IN_QUERY, type SignInFailure } from "./sign-in-reasons";
import { withoutFileTokensResponse } from "./without-file-tokens";

/** The Workers rate limiting binding's shape (`RateLimit`): one call counts one request against `key`. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Deps {
  vars: WorkerVars;
  /**
   * Throttles, each checked before a Durable Object is created or read. Sign-in: `ip` per
   * client address, `pending` per browser's pending sign-in cookie. `session`: session reads
   * (`/bff/session`, `/bff/api/*`, sign-out) per client address.
   */
  limits: { ip: RateLimiter; pending: RateLimiter; session: RateLimiter };
  assets: AssetFetcher;
  /** The session (or pending sign-in) with this opaque id. */
  session(id: string): SessionApi;
  fetch: typeof fetch;
  now: () => number;
  /** The isolate's issuer readiness check, run before a sign-in start leaves for the issuer. */
  readiness: IssuerReadiness;
  /**
   * The largest chat file relayed, `MAX_FILE_BYTES` when unset. Set only by tests, to a size
   * they can stream past; never read from a request or the environment.
   */
  maxFileBytes?: number;
}

const LOGIN_TTL_MS = 10 * 60_000;
const RELAY_TIMEOUT_MS = 30_000;
/** How long one upstream call may take: a file's bytes and a DevBox action need longer than the rest. */
const timeoutOf = (op: RelayOperation) =>
  op.kind === "file" ? FILE_TIMEOUT_MS : op.kind === "devbox-action" ? DEVBOX_ACTION_TIMEOUT_MS : RELAY_TIMEOUT_MS;
/**
 * An upload streams from the browser through to the server, so its time is the person's own
 * connection. It is given up when no bytes moved for `UPLOAD_IDLE_MS` (after the last byte,
 * that bounds the server's answer), and in any case after `UPLOAD_TIMEOUT_MS`, the desktop
 * host's bound for the same file.
 */
export const UPLOAD_IDLE_MS = 60_000;
export const UPLOAD_TIMEOUT_MS = 600_000;
/** A chat file of up to 50 MiB downloads within the desktop host's bound for the same file. */
export const FILE_TIMEOUT_MS = 600_000;

const loginFailure = (reason: SignInFailure) => redirect(`/login?${SIGN_IN_QUERY}=${reason}`, 303);

/** Fetch metadata: true when the browser says the request came from another site. */
function fromAnotherSite(request: Request, allowNone: boolean): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site === null || site === "same-origin") return false;
  return !(allowNone && site === "none");
}

function sessionId(request: Request): string | null {
  const id = readCookies(request).get(SESSION_COOKIE);
  return id && OPAQUE_ID.test(id) ? id : null;
}

/** Origin check: the exact app origin, and not a cross-site fetch. */
function fromThisApp(request: Request, config: BffConfig): boolean {
  return request.headers.get("origin") === config.appOrigin && !fromAnotherSite(request, false);
}

/** Double-submit token: header equals cookie equals the session's token. */
function csrfTokenValid(request: Request, sessionCsrf: string): boolean {
  const header = request.headers.get(CSRF_HEADER) ?? "";
  const cookie = readCookies(request).get(CSRF_COOKIE) ?? "";
  return header.length > 0 && safeEqual(header, cookie) && safeEqual(header, sessionCsrf);
}

/** The account the request names, or null when it names none (a page built before pages named it). */
function namedAccount(request: Request): string | null {
  const named = request.headers.get(ACCOUNT_HEADER);
  return named ? named : null;
}

/** True when the request names an account other than `accountId`. */
function namesAnotherAccount(request: Request, accountId: string): boolean {
  const named = namedAccount(request);
  return named !== null && !safeEqual(named, accountHeaderValue(accountId));
}

const csrfFailed = () => errorResponse(403, "csrf_failed", "This request was refused. Reload the page.");

/**
 * Refuses a request the session's account may not answer: one naming another account
 * (`account_changed`) or, when `required`, one naming none (`client_outdated`). Neither
 * account id is logged.
 */
function refuseForAccount(request: Request, accountId: string, op: string, required: boolean): Response | null {
  if (namedAccount(request) === null) {
    if (!required) return null;
    console.warn(JSON.stringify({ event: "bff.client_outdated", op }));
    return errorResponse(409, CLIENT_OUTDATED_CODE, "Dewee Chat was updated. Reload to continue.");
  }
  if (!namesAnotherAccount(request, accountId)) return null;
  console.warn(JSON.stringify({ event: "bff.account_changed", op }));
  return errorResponse(409, ACCOUNT_CHANGED_CODE, "This page is signed in as another account. Reload the page.");
}

/**
 * The checks every state-changing request passes before anything else happens: same origin,
 * then the account the page acts for, then the CSRF token. The account is checked before the
 * token, so a tab still showing an earlier account (which also holds that account's token) is
 * told the account changed rather than that its token is stale. `who` comes from
 * `SessionApi.identity`, which never refreshes, so a refused request reaches no upstream at all.
 */
function refuseStateChange(request: Request, config: BffConfig, who: SessionView, op: string): Response | null {
  if (!fromThisApp(request, config)) return csrfFailed();
  const refused = refuseForAccount(request, who.user.id, op, true);
  if (refused) return refused;
  if (!csrfTokenValid(request, who.csrf)) return csrfFailed();
  return null;
}

/** Marks a relay answer with the account it belongs to, so a page acting for another account can discard it. */
function forAccount(response: Response, accountId: string): Response {
  const out = new Response(response.body, response);
  out.headers.set(ACCOUNT_HEADER, accountHeaderValue(accountId));
  return out;
}

/**
 * True when this browser may start or finish a sign-in now. Counts the client address and,
 * when the browser holds one, its pending sign-in id. A limiter that fails counts as limited:
 * sign-in is refused rather than left unthrottled.
 */
async function signInAllowed(request: Request, deps: Deps): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const pending = readCookies(request).get(LOGIN_COOKIE);
  try {
    const byIp = await deps.limits.ip.limit({ key: `sign-in:${ip}` });
    if (!byIp.success) return false;
    if (pending && OPAQUE_ID.test(pending)) {
      const byPending = await deps.limits.pending.limit({ key: `pending:${pending}` });
      if (!byPending.success) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The pending sign-in (if any) is kept, so the person can finish it once the limit resets. */
const rateLimited = () => {
  const res = loginFailure("rate_limited");
  res.headers.set("retry-after", "60");
  return res;
};

/**
 * True when this address may reach a session's Durable Object now. Any well-formed cookie
 * reaches one, so this bounds what a flood of made-up session ids can cost. A limiter that
 * fails lets the request through: signed-in people keep working, and a miss writes nothing.
 */
async function sessionReadAllowed(request: Request, deps: Deps): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  try {
    return (await deps.limits.session.limit({ key: `session:${ip}` })).success;
  } catch {
    console.warn(JSON.stringify({ event: "bff.session_limit", outcome: "limiter_failed" }));
    return true;
  }
}

const sessionLimited = () => {
  console.warn(JSON.stringify({ event: "bff.session_limit", outcome: "rate_limited" }));
  return errorResponse(429, "rate_limited", "Too many requests. Try again in a minute.", { retryAfterSeconds: 60 });
};

const sessionEnded = () =>
  withCookies(errorResponse(401, "session_ended", "Your session has ended. Sign in again."), clearSessionCookies());

const unavailable = () => errorResponse(503, "sign_in_unavailable", "Sign-in for this app is not available right now.");

/** The BFF's own answer when the upstream could not answer usefully: 503 when nothing came back, else the upstream's 5xx status. */
const upstreamUnavailable = (status = 503, extra: { retryAfterSeconds?: number } = {}) =>
  errorResponse(status, "upstream_unavailable", "Dewee is not reachable. Try again.", extra);

/** A URL's host name as DNS compares it: lower case, without a trailing dot. */
const hostName = (url: URL) => url.hostname.toLowerCase().replace(/\.$/, "");

/** The last unusable `DEWEE_CHAT_APP_VIEW_ORIGIN` reported by this isolate, so each value is logged once. */
let reportedViewsSetting: string | undefined;

export async function handle(request: Request, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const config = resolveConfig(deps.vars);
  const views = config?.appViewOrigin ?? null;
  if (config && views !== null) {
    if (url.origin === views) return serveAppView(request, config.appOrigin);
    // Any other form of the sandbox host name (another scheme or port, a trailing dot) gets
    // nothing: never the app, its service worker or the BFF, which would set cookies there.
    if (hostName(url) === hostName(new URL(views))) return refuseAppView(request);
  }
  if (url.pathname !== "/bff" && !url.pathname.startsWith("/bff/")) return serveAsset(request, deps.assets, views);
  let res: Response;
  if (!config) {
    console.error(JSON.stringify({ event: "bff.config_invalid" }));
    res = errorResponse(503, "not_configured", "This app is not configured.");
  } else {
    try {
      res = await route(request, url, config, deps);
    } catch (error) {
      console.error(JSON.stringify({ event: "bff.error", name: error instanceof Error ? error.name : "unknown" }));
      res = errorResponse(500, "internal", "Something went wrong. Try again.");
    }
  }
  if (!res.headers.has("cache-control")) {
    res = new Response(res.body, res);
    res.headers.set("cache-control", "no-store");
  }
  // A file answer keeps its own policy as a second one, so both apply and it runs nothing.
  const filePolicy = res.headers.get("content-security-policy") === FILE_CSP;
  const out = applySecurityHeaders(res, views);
  if (filePolicy) out.headers.append("content-security-policy", FILE_CSP);
  return out;
}

async function route(request: Request, url: URL, config: BffConfig, deps: Deps): Promise<Response> {
  const path = url.pathname;
  if (path === "/bff/session") return request.method === "GET" ? getSession(request, config, deps) : methodNotAllowed();
  if (path === "/bff/auth/login") return request.method === "GET" ? login(request, url, config, deps) : methodNotAllowed();
  if (path === "/bff/auth/callback") return request.method === "GET" ? callback(request, url, config, deps) : methodNotAllowed();
  if (path === "/bff/auth/logout") return request.method === "POST" ? logout(request, config, deps) : methodNotAllowed();
  if (path.startsWith("/bff/api/")) return relay(request, url, config, deps);
  return errorResponse(404, "not_found", "This operation is not available.");
}

const methodNotAllowed = () => errorResponse(405, "method_not_allowed", "This method is not allowed here.");

function tokenClient(config: BffConfig, deps: Deps): TokenClient | null {
  if (!config.signIn.available) return null;
  return createTokenClient({
    issuer: config.signIn.issuer,
    clientSecret: config.signIn.clientSecret,
    redirectUri: redirectUriFor(config.appOrigin),
    fetch: deps.fetch,
    now: deps.now,
  });
}

/**
 * What the page may know: whether sign-in is offered, the issuer it signs in to and who runs
 * it, the signed-in display identity and that server's console origin (null: none named), and
 * the origin mini-app views are framed from (null while views are off). Never a token.
 */
async function getSession(request: Request, config: BffConfig, deps: Deps): Promise<Response> {
  if (fromAnotherSite(request, false)) return errorResponse(403, "origin_not_allowed", "Not allowed from another site.");
  const signIn = config.signIn;
  const viewsSetting = deps.vars.DEWEE_CHAT_APP_VIEW_ORIGIN;
  if (viewsSetting && config.appViewOrigin === null && viewsSetting !== reportedViewsSetting) {
    reportedViewsSetting = viewsSetting;
    console.error(JSON.stringify({ event: "bff.config_invalid", setting: "DEWEE_CHAT_APP_VIEW_ORIGIN" }));
  }
  const body = {
    signIn: signIn.available ? "available" : "unavailable",
    reason: signIn.available ? null : signIn.reason,
    issuer: signIn.available ? signIn.issuer : null,
    // Who runs that issuer, for the sign-in copy only: "cloud" or "self-hosted".
    issuerKind: signIn.available ? issuerKind(signIn.issuer) : null,
    appViewOrigin: config.appViewOrigin,
    session: null as null | { user: { id: string; email: string; displayName: string }; expiresAt: string; consoleOrigin: string | null },
    csrfToken: null as string | null,
  };
  const id = sessionId(request);
  if (!id || !signIn.available) return jsonResponse(body);
  if (!(await sessionReadAllowed(request, deps))) return sessionLimited();
  const session = deps.session(id);
  // A page acting for another account (it names that account) learns who is signed in now
  // from the stored session, so it never makes this account's token refresh.
  const stored = namedAccount(request) === null ? null : await session.identity();
  const view = stored && namesAnotherAccount(request, stored.user.id) ? stored : await session.view();
  if (!view) return withCookies(jsonResponse(body), clearSessionCookies());
  body.session = { user: view.user, expiresAt: new Date(view.expiresAt).toISOString(), consoleOrigin: view.consoleOrigin ?? null };
  body.csrfToken = view.csrf;
  const maxAge = (view.expiresAt - deps.now()) / 1000;
  return withCookies(jsonResponse(body), [sessionCookie(id, maxAge), csrfCookie(view.csrf, maxAge)]);
}

async function login(request: Request, url: URL, config: BffConfig, deps: Deps): Promise<Response> {
  if (!config.signIn.available) return loginFailure("unavailable");
  if (fromAnotherSite(request, true)) return errorResponse(403, "origin_not_allowed", "Start sign-in from this app.");
  if (!(await signInAllowed(request, deps))) {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "rate_limited", step: "login" }));
    return rateLimited();
  }
  // Nobody is sent to an issuer that cannot take the sign-in (down, too slow, or without the
  // client API): the app explains it instead. Checked before anything is created or replaced,
  // so another tab's pending sign-in and its cookie stay as they are.
  const issuer = await deps.readiness.check(config.signIn.issuer, deps.fetch, deps.now);
  if (!issuer.ready) {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "issuer_unavailable", code: loggableCode(issuer.code) }));
    return loginFailure("unavailable");
  }
  // A sign-in already pending in this browser (another tab) is replaced. Its `state` is kept,
  // so that tab's return can be told the sign-in continued elsewhere.
  const earlierId = readCookies(request).get(LOGIN_COOKIE);
  const superseded = earlierId && OPAQUE_ID.test(earlierId) ? await deps.session(earlierId).supersedeLogin() : [];
  const loginId = randomToken();
  const state = randomToken();
  const codeVerifier = randomToken(48);
  // The server check, read once per sign-in: which scope to ask for, and where the console is.
  const check = await readMeta(config.signIn.issuer, deps.fetch);
  const consoleOrigin = consoleOriginOf(check?.meta);
  await deps.session(loginId).startLogin({
    state,
    codeVerifier,
    returnTo: safeReturnPath(url.searchParams.get("return_to")),
    expiresAt: deps.now() + LOGIN_TTL_MS,
    ...(superseded.length > 0 ? { superseded } : {}),
    ...(consoleOrigin ? { consoleOrigin } : {}),
  });
  // `devices` and `search` are asked for only when the server's check says it knows workspace
  // search: a server refuses a sign-in naming a scope it does not know. A check without a usable
  // answer leaves both out, so the sign-in works as before and Devices and search read "sign in
  // again" until a later sign-in on a server that knows them.
  // `workspace_controls` is asked for only when this page was signed in and its capability read
  // proved the server takes it; nothing before sign-in says so.
  const known = url.searchParams.get(WORKSPACE_CONTROLS_PARAM) === "1" ? SCOPE_WITH_WORKSPACE_CONTROLS : SCOPE_WITH_DEVICES_AND_SEARCH;
  const base = serverKnowsSearchScope(check?.meta) ? known : SCOPE;
  // Changing the Computer Use policy is consented on its own, beside `workspace_controls`, which the
  // server requires with it, and only where the check says it knows the scope.
  const asked =
    base === SCOPE_WITH_WORKSPACE_CONTROLS && serverKnowsComputerPolicyScope(check?.meta) ? `${base} ${COMPUTER_POLICY_SCOPE}` : base;
  // `devbox` has its own word in the check. An earlier sign-in without it reads "sign in again".
  const devbox = serverKnowsDevboxControlScope(check?.meta) ? DEVBOX_SCOPE_WITH_CONTROL : DEVBOX_SCOPE;
  const withDevbox = serverKnowsDevboxScope(check?.meta) ? `${asked} ${devbox}` : asked;
  // `actions` (setup cards) is asked for only when the check says the server has them.
  const withActions = serverKnowsActionsScope(check?.meta) ? `${withDevbox} ${SETUP_ACTIONS_SCOPE}` : withDevbox;
  // `agents` (creating and changing agents): the server drops it while its switch is off.
  const withAgents = serverKnowsAgentsScope(check?.meta) ? `${withActions} ${AGENTS_SCOPE}` : withActions;
  // `knowledge_write` (adding a document) has its own word in the check.
  const withWrites = serverKnowsKnowledgeWriteScope(check?.meta) ? `${withAgents} ${KNOWLEDGE_WRITE_SCOPE}` : withAgents;
  // `usage_write` (changing spend caps) has its own word in the check.
  const withCaps = serverKnowsUsageWriteScope(check?.meta) ? `${withWrites} ${USAGE_WRITE_SCOPE}` : withWrites;
  const meta = check?.meta as { supports?: { collab?: unknown } } | undefined;
  const scope = meta?.supports?.collab === true ? `${withCaps} collab` : withCaps;
  const target = authorizeUrl(config.signIn.issuer, redirectUriFor(config.appOrigin), state, await pkceChallenge(codeVerifier), scope);
  // The pending sign-in is bound to this browser by an HttpOnly cookie, checked with `state` on return.
  const cookie = serializeCookie(LOGIN_COOKIE, loginId, { maxAge: LOGIN_TTL_MS / 1000, httpOnly: true, sameSite: "Lax" });
  return withCookies(redirect(target, 302), [cookie]);
}

async function callback(request: Request, url: URL, config: BffConfig, deps: Deps): Promise<Response> {
  const clearLogin = serializeCookie(LOGIN_COOKIE, "", { maxAge: 0, httpOnly: true, sameSite: "Lax" });
  const fail = (reason: SignInFailure) => withCookies(loginFailure(reason), [clearLogin]);
  const tokens = tokenClient(config, deps);
  if (!tokens) return fail("unavailable");

  if (!(await signInAllowed(request, deps))) {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "rate_limited", step: "callback" }));
    return rateLimited();
  }
  const loginId = readCookies(request).get(LOGIN_COOKIE);
  if (!loginId || !OPAQUE_ID.test(loginId)) return fail("expired");
  // One-time, but only for the return that carries this sign-in's `state`: whatever happens
  // next, it cannot be completed again. A return with another `state` (a superseded tab, a
  // forged cross-site callback) spends nothing and leaves the login cookie for the real one.
  const taken = await deps.session(loginId).takeLogin(url.searchParams.get("state") ?? "");
  if (!taken.ok && taken.reason === "superseded") {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "superseded" }));
    return loginFailure("superseded");
  }
  if (!taken.ok && taken.reason === "mismatch") {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "state_mismatch" }));
    return loginFailure("failed");
  }
  if (!taken.ok) return fail("expired");
  const pending = taken.pending;
  const error = url.searchParams.get("error");
  if (error) return fail(error === "access_denied" ? "denied" : "failed");
  const code = url.searchParams.get("code") ?? "";
  if (!/^[A-Za-z0-9._~-]{1,512}$/.test(code)) return fail("failed");

  const exchanged = await tokens.exchange(code, pending.codeVerifier);
  if (!exchanged.ok && exchanged.kind === "client_auth") {
    // The Worker's own credentials were refused: nothing the person can fix by trying again.
    console.error(JSON.stringify({ event: "bff.client_auth_failed", step: "exchange", code: exchanged.code }));
    return fail("unavailable");
  }
  if (!exchanged.ok) {
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "exchange_failed", code: loggableCode(exchanged.code) }));
    return fail("failed");
  }
  const user = await tokens.me(exchanged.tokens.accessToken);
  if (!user) {
    await tokens.revoke(exchanged.tokens.refreshToken).catch(() => false);
    console.warn(JSON.stringify({ event: "bff.sign_in", outcome: "identity_unavailable" }));
    return fail("failed");
  }

  // A previous session in this browser ends here, so one browser never holds two sign-ins.
  const previous = sessionId(request);
  if (previous)
    await deps
      .session(previous)
      .signOut()
      .catch(() => undefined);

  // A fresh id at sign-in: an id that existed before authentication is never promoted.
  const id = randomToken();
  const csrf = randomToken();
  await deps.session(id).create({
    tokens: exchanged.tokens,
    user,
    csrf,
    ...(pending.consoleOrigin ? { consoleOrigin: pending.consoleOrigin } : {}),
  });
  const maxAge = (exchanged.tokens.refreshExpiresAt - deps.now()) / 1000;
  return withCookies(redirect(pending.returnTo, 303), [clearLogin, sessionCookie(id, maxAge), csrfCookie(csrf, maxAge)]);
}

async function logout(request: Request, config: BffConfig, deps: Deps): Promise<Response> {
  const id = sessionId(request);
  if (!id) return withCookies(jsonResponse({ signedOut: true, revoked: false }), clearSessionCookies());
  if (!(await sessionReadAllowed(request, deps))) return sessionLimited();
  const session = deps.session(id);
  const who = await session.identity();
  if (!who) return withCookies(jsonResponse({ signedOut: true, revoked: false }), clearSessionCookies());
  const refused = refuseStateChange(request, config, who, "logout");
  if (refused) return refused;
  const { revoked } = await session.signOut();
  return withCookies(jsonResponse({ signedOut: true, revoked }), clearSessionCookies());
}

/** A signal that aborts an upload once it stalls or runs past its bound; `stop` ends the watch. */
function uploadDeadline(upload: CountedUpload): { signal: AbortSignal; stop(): void } {
  const controller = new AbortController();
  const started = Date.now();
  const check = () => {
    const left = Math.min(upload.lastMoved() + UPLOAD_IDLE_MS, started + UPLOAD_TIMEOUT_MS) - Date.now();
    if (left <= 0) controller.abort(new DOMException("The upload stalled or ran too long.", "TimeoutError"));
    else timer = setTimeout(check, left);
  };
  let timer = setTimeout(check, UPLOAD_IDLE_MS);
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

async function callUpstream(op: RelayOperation, issuer: string, token: string, deps: Deps): Promise<Response | null> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: op.stream ? "text/event-stream" : op.kind === "file" ? "*/*" : "application/json",
  };
  if (op.body) headers["content-type"] = "application/json";
  if (op.uploadBody) headers["content-type"] = op.uploadBody.type;
  // Only the reconnect carries one; a resend after a 401 goes with the same key.
  if (op.idempotencyKey) headers["idempotency-key"] = op.idempotencyKey;
  const deadline = op.uploadBody ? uploadDeadline(op.uploadBody) : null;
  // `duplex` is how a streamed request body is declared to fetch; the Workers runtime streams it either way.
  const init: RequestInit & { duplex?: "half" } = {
    method: op.method,
    headers,
    body: op.uploadBody?.stream ?? (op.body ? JSON.stringify(op.body) : undefined),
    redirect: "manual",
    // A stream runs as long as the answer; it ends when either side closes it. A file's bytes
    // still arrive after its headers, so the deadline covers the whole download.
    signal: op.stream ? undefined : (deadline?.signal ?? AbortSignal.timeout(timeoutOf(op))),
  };
  if (op.uploadBody) init.duplex = "half";
  try {
    return await deps.fetch(`${issuer}${CLIENT_API}${op.upstreamPath}`, init);
  } catch {
    return null;
  } finally {
    deadline?.stop();
  }
}

/**
 * Passes the upstream answer through with only its content type, retry hint and status. An
 * upstream failure (any 5xx, JSON or not) keeps its status and whole-seconds retry hint but gets
 * the BFF's own envelope, so nothing of its body, whatever its shape, reaches the browser.
 */
function relayResponse(upstream: Response): Response {
  const type = upstream.headers.get("content-type") ?? "";
  const known = /^application\/json\b/i.test(type) || /^text\/event-stream\b/i.test(type);
  if (upstream.status >= 300 && upstream.status < 400) {
    void upstream.body?.cancel();
    return errorResponse(502, "upstream_invalid", "The server gave an unexpected answer. Try again.");
  }
  const retryAfter = upstream.headers.get("retry-after");
  const retryHint = retryAfter && /^\d{1,6}$/.test(retryAfter) ? retryAfter : null;
  if (upstream.status >= 500) {
    void upstream.body?.cancel();
    return upstreamUnavailable(upstream.status, retryHint ? { retryAfterSeconds: Number(retryHint) } : {});
  }
  if (!known) {
    void upstream.body?.cancel();
    // A page 404: no route of the client API matched (an older server). A switched-off client
    // API and a lost membership answer JSON `not_found` instead, which is relayed as is.
    if (upstream.status === 404)
      return errorResponse(404, "client_api_unavailable", "Sign-in for this app is not available on this server.");
    return errorResponse(502, "upstream_invalid", "The server gave an unexpected answer. Try again.");
  }
  const headers = new Headers({ "content-type": type, "cache-control": "no-store" });
  if (retryHint) headers.set("retry-after", retryHint);
  return new Response(upstream.body, { status: upstream.status, headers });
}

/** What a file answer may never be read as by the page: a document with script, frames or plugins. */
export const FILE_CSP = "default-src 'none'; sandbox";

/**
 * Relays a chat file open. Only a 200 is a file; any other success, a redirect (never followed)
 * and a declared length past `max` (`MAX_FILE_BYTES`) are refused, and every failure is relayed as any
 * other. The file goes on with headers built here and nothing else of the upstream's: its type
 * only when it is a passive one (`servedFileType`, else `application/octet-stream`), an
 * `attachment` disposition with a safe name, `nosniff`, a policy that runs nothing, and
 * `no-store`. Its bytes are counted as they pass, and the download fails past the cap whatever
 * length was declared, so the page never gets more than `max` bytes. It gets exactly `max` bytes
 * before the failure, so a page that counts them can tell a file cut off for its size from a
 * connection that dropped.
 */
function fileResponse(upstream: Response, max: number): Response {
  if (upstream.status !== 200 && upstream.status < 300) {
    void upstream.body?.cancel();
    return errorResponse(502, "upstream_invalid", "The server gave an unexpected answer. Try again.");
  }
  if (upstream.status !== 200) return relayResponse(upstream);
  const declared = upstream.headers.get("content-length");
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > max)) {
    void upstream.body?.cancel();
    return errorResponse(413, "file_too_large", "This file is too large to open here.");
  }
  const counted = upstream.body ? cappedBody(upstream.body, max) : null;
  return new Response(counted, {
    status: 200,
    headers: {
      "content-type": servedFileType(upstream.headers.get("content-type")),
      "content-disposition": attachmentDisposition(dispositionFileName(upstream.headers.get("content-disposition"), "file")),
      "x-content-type-options": "nosniff",
      "content-security-policy": FILE_CSP,
      "cache-control": "no-store",
    },
  });
}

/**
 * `body` passed on up to `max` bytes, failing at the first byte past it. Read only as the page
 * reads (a pull per chunk it takes), so the page holds exactly `max` bytes when the failure
 * reaches it: a page that counts them tells a file cut off for its size from a dropped connection.
 */
function cappedBody(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const tooLarge = () => new RangeError("The file is larger than its limit.");
  let size = 0;
  let over = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (over) {
          void reader.cancel().catch(() => {});
          controller.error(tooLarge());
          return;
        }
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return controller.close();
          if (!value.byteLength) continue;
          const room = max - size;
          if (room <= 0) {
            void reader.cancel().catch(() => {});
            return controller.error(tooLarge());
          }
          // The rest of a chunk that crosses the cap is past it: this part goes on, and the next
          // pull (once the page took it) fails.
          const part = value.byteLength > room ? value.subarray(0, room) : value;
          size += part.byteLength;
          over = part !== value;
          return controller.enqueue(part);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Relays the capability read. An older server without the route may answer it with a page (a
 * success status, a body, and a content type that is not JSON); that says the route is missing,
 * so the browser gets `client_api_unavailable`, the code a page 404 gets, and the app keeps its
 * chat as before the route existed. It is never `not_found`: the server answers a lost membership
 * with that, and that must stay closed. An empty success answer is an unexpected answer.
 */
async function capabilitiesResponse(upstream: Response): Promise<Response> {
  const type = upstream.headers.get("content-type") ?? "";
  if (upstream.ok && !/^application\/json\b/i.test(type)) {
    if (!(await startsWithContent(upstream))) {
      return errorResponse(502, "upstream_invalid", "The server gave an unexpected answer. Try again.");
    }
    return errorResponse(404, "client_api_unavailable", "This server does not report what it offers.");
  }
  return relayResponse(upstream);
}

/**
 * True when `res` has a body with anything but whitespace. Reads only until the first such byte
 * (a page shows it in its first chunk) and drops the rest, never the whole page.
 */
async function startsWithContent(res: Response): Promise<boolean> {
  const reader = res.body?.getReader();
  if (!reader) return false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      const bytes: Uint8Array = value;
      if (bytes.some((b) => b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) return true;
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Largest reconnect answer read; the upstream's is two short fields. */
const MAX_RECONNECT_BYTES = 16 * 1024;

/**
 * Relays a reconnect answer. A success is read (up to `MAX_RECONNECT_BYTES`) and passed on only
 * as `{handoff_url, expires_at}` built again, and only when the link is https on the server this
 * session signed in to or on the console origin that server advertises (`reconnectHandoff`). The
 * server check is read (`readMeta`) only for a well-formed link off the sign-in origin
 * (`needsConsoleOrigin`), after the reconnect was answered, so the write is never sent again. A
 * link anywhere else, or anywhere but the sign-in origin while the server advertises no console
 * origin, is never passed on: the answer is 502 `handoff_refused`, which the page explains without
 * opening anything. A success that cannot be read, including one that is not JSON, and a server
 * check without a usable answer are 502 `upstream_invalid`, an answer the page reads as an unknown
 * outcome. Every answer that is not a success is relayed as any other.
 */
async function reconnectResponse(upstream: Response, issuer: string, doFetch: typeof fetch): Promise<Response> {
  if (!upstream.ok) return relayResponse(upstream);
  const unreadable = () => errorResponse(502, "upstream_invalid", "The server gave an unexpected answer. Try again.");
  // A success of any other type (a stream, a page, no type) is never relayed: its link is unchecked.
  const type = upstream.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type) || Number(upstream.headers.get("content-length") ?? "0") > MAX_RECONNECT_BYTES) {
    void upstream.body?.cancel();
    return unreadable();
  }
  const text = await upstream.text().catch(() => null);
  if (text === null || text.length > MAX_RECONNECT_BYTES) return unreadable();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return unreadable();
  }
  let handoff = reconnectHandoff(body, issuer);
  if (!handoff && needsConsoleOrigin(body, issuer)) {
    const check = await readMeta(issuer, doFetch);
    if (!check) return unreadable();
    handoff = reconnectHandoff(body, issuer, check.meta);
  }
  if (!handoff)
    return errorResponse(502, "handoff_refused", "The server's reconnect link is not on this server or its console, so it was not opened.");
  return jsonResponse(handoff);
}

/**
 * A DevBox action the server could not carry out. `devbox_result_unknown` says it may or may not
 * have happened, so the page reads the box again; `devbox_unavailable` says nothing changed.
 */
const devboxUnavailable = (reason: string) =>
  jsonResponse({ error: { code: DEVBOX_RUNTIME_UNAVAILABLE, message: "The DevBox could not be reached.", details: { reason } } }, 503);

/**
 * Relays a DevBox action's answer. A JSON success and a refusal (4xx) pass as any other answer.
 * Of a server failure only a known reason passes (read up to `DEVBOX_REFUSAL_MAX`). Everything
 * else, a redirect and an answer that is not JSON included, came after the action was sent, so
 * its result is not known.
 */
async function devboxActionResponse(upstream: Response): Promise<Response> {
  const json = /^application\/json\b/i.test(upstream.headers.get("content-type") ?? "");
  if (upstream.status >= 400 && upstream.status < 500) return relayResponse(upstream);
  if (upstream.ok && json) return relayResponse(upstream);
  if (upstream.status < 500 || !json || Number(upstream.headers.get("content-length") ?? "0") > DEVBOX_REFUSAL_MAX) {
    void upstream.body?.cancel();
    return devboxUnavailable(DEVBOX_RESULT_UNKNOWN);
  }
  const text = await upstream.text().catch(() => "");
  let error: { code?: unknown; details?: { reason?: unknown } | null } | undefined;
  try {
    if (text.length <= DEVBOX_REFUSAL_MAX) error = (JSON.parse(text) as { error?: typeof error } | null)?.error;
  } catch {
    // Not readable: the result stays unknown.
  }
  const reason = error?.code === DEVBOX_RUNTIME_UNAVAILABLE ? error.details?.reason : undefined;
  return devboxUnavailable(typeof reason === "string" && DEVBOX_UNAVAILABLE_REASONS.has(reason) ? reason : DEVBOX_RESULT_UNKNOWN);
}

/** Largest workspace list read to decide whether to cache it; larger lists are passed through uncached. */
const MAX_WORKSPACES_BYTES = 256 * 1024;

/**
 * True when the list names no workspace the member can open now (active or ready). An answer the
 * page cannot read says nothing about that, so it is never cached: the next read asks again.
 */
function noOpenWorkspace(body: unknown): boolean {
  try {
    return readWorkspaceListing(body).open.length === 0;
  } catch {
    return false;
  }
}

/**
 * Relays the workspace list. A list with no open workspace is remembered for a short
 * while, so a member without one does not send every request of the app to the upstream.
 */
async function workspacesResponse(upstream: Response, session: SessionApi): Promise<Response> {
  const type = upstream.headers.get("content-type") ?? "";
  const declared = Number(upstream.headers.get("content-length") ?? "0");
  if (upstream.status !== 200 || !/^application\/json\b/i.test(type) || declared > MAX_WORKSPACES_BYTES) return relayResponse(upstream);
  const text = await upstream.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Passed through as the upstream sent it; never cached.
  }
  if (text.length <= MAX_WORKSPACES_BYTES && noOpenWorkspace(body)) await session.cacheEmptyWorkspaces(text);
  return new Response(text, { status: 200, headers: { "content-type": type, "cache-control": "no-store" } });
}

async function relay(request: Request, url: URL, config: BffConfig, deps: Deps): Promise<Response> {
  if (!config.signIn.available) return unavailable();
  const id = sessionId(request);
  if (!id) return errorResponse(401, "unauthenticated", "Sign in to continue.");
  const unsafe = request.method !== "GET" && request.method !== "HEAD";
  if (!unsafe && fromAnotherSite(request, false)) return errorResponse(403, "origin_not_allowed", "Not allowed from another site.");

  const op = await resolveOperation(request, url.pathname.slice("/bff/api".length), url.searchParams);
  if (op instanceof Response) return op;

  if (!(await sessionReadAllowed(request, deps))) return sessionLimited();
  const session = deps.session(id);
  // Every answer that carries account data names the session's account, so it is read for reads too.
  const who = await session.identity();
  if (!who) return sessionEnded();
  const account = who.user.id;
  // Refused before a token is loaded or refreshed: nothing reaches the upstream. A read naming
  // another account is refused too; a read naming none (a page built before pages named it) is not.
  const refused = unsafe ? refuseStateChange(request, config, who, op.name) : refuseForAccount(request, account, op.name, false);
  if (refused) return refused;
  // An upload's body is opened only now, once the session and CSRF checks passed. It streams
  // upstream and is never held, so it can be sent once only.
  if (op.upload) {
    const body = countedUpload(request);
    if (body instanceof Response) return body;
    op.uploadBody = body;
  }

  const action = op.kind === "devbox-action";
  /** No token to send with, or none after a refused one: a DevBox action did not run. */
  const noToken = () => (action ? devboxUnavailable("devbox_unavailable") : upstreamUnavailable());
  let access = await session.accessToken();
  if (!access.ok) return access.reason === "ended" ? sessionEnded() : noToken();
  if (op.name === "workspaces") {
    // An explicit retry reads the upstream again; otherwise a recent "no open workspace" answer is reused.
    if (op.fresh) await session.forgetWorkspaces();
    else {
      const cached = await session.cachedEmptyWorkspaces();
      if (cached !== null)
        return forAccount(new Response(cached, { headers: { "content-type": "application/json", "cache-control": "no-store" } }), account);
    }
  }
  let upstream = await callUpstream(op, config.signIn.issuer, access.token, deps);
  if (op.uploadBody?.overLimit()) {
    void upstream?.body?.cancel();
    return errorResponse(413, "request_too_large", "The file is larger than 10 MB.");
  }
  if (upstream?.status === 401) {
    // The access token was refused before anything ran: refresh once (unless another request did) and retry.
    void upstream.body?.cancel();
    access = await session.refreshAfterReject(access.token);
    if (!access.ok) return access.reason === "ended" ? sessionEnded() : noToken();
    // A DevBox action is sent once: the person presses again, under the new token, if they still want it.
    if (action) return errorResponse(409, DEVBOX_NOT_REPEATED, "Your sign-in was renewed. Nothing was sent again.");
    // An upload's body went with the refused call: the page sends the file again, once, under the new token.
    if (op.upload) return errorResponse(409, "upload_retry", "Send the file again.");
    upstream = await callUpstream(op, config.signIn.issuer, access.token, deps);
    if (upstream?.status === 401) {
      void upstream.body?.cancel();
      await session.signOut().catch(() => undefined);
      return sessionEnded();
    }
  }
  if (!upstream) return action ? devboxUnavailable(DEVBOX_RESULT_UNKNOWN) : upstreamUnavailable();
  if (upstream.status >= 500) console.warn(JSON.stringify({ event: "bff.relay", op: op.name, status: upstream.status }));
  return forAccount(
    op.name === "workspaces"
      ? await workspacesResponse(upstream, session)
      : op.name === "capabilities"
        ? await capabilitiesResponse(upstream)
        : op.name === "connector.reconnect"
          ? await reconnectResponse(upstream, config.signIn.issuer, deps.fetch)
          : action
            ? await devboxActionResponse(upstream)
            : op.kind === "file"
              ? fileResponse(upstream, deps.maxFileBytes ?? MAX_FILE_BYTES)
              : // A chat answer may carry the server's file tokens: none of them reaches the browser.
                op.name === "chat.stream" || op.name === "chat.history"
                ? await withoutFileTokensResponse(relayResponse(upstream))
                : relayResponse(upstream),
    account,
  );
}
