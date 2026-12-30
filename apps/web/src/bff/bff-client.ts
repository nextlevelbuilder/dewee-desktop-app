/**
 * Same-origin calls to the chat web BFF (`/bff/*`). The browser holds no token: the
 * HttpOnly session cookie travels with each request, and state-changing requests add
 * the CSRF token the BFF handed out in `/bff/session`. Errors become `RpcError`s with
 * the client's error codes, so `classifyError` explains them like any other failure.
 *
 * Every tab of a browser shares the one session cookie, so another tab can sign this
 * page's account out and another one in. The page is bound to the account of the first
 * session it read and names it on every request (`x-dewee-account`); the BFF refuses a
 * state-changing request for any other account. Once the page learns the account changed
 * (a refusal, an answer for another account, or a session read), it sends nothing more,
 * never adopts the other account's CSRF token, and discards answers for that account.
 *
 * Another tab may also have signed the same person in again, which replaces the CSRF token this
 * page holds. The BFF checks the token before it does anything for a request, so a request it
 * refuses for the token did not run: the session is read once, and while it is still this
 * page's account's, the request is sent once more with the new token (`sendRepeatable`). A request
 * made with `once` is the exception: it fails as not sent, and the person presses again.
 */
import {
  APPROVAL_CONFLICT_CODES,
  APPROVAL_CONFLICT_REASONS,
  ClientError,
  CONSOLE_REQUIRED,
  consoleOriginOf,
  DEVBOX_NOT_REPEATED,
  DEVBOX_RUNTIME_UNAVAILABLE,
  DEVBOX_UNAVAILABLE_REASONS,
  HAND_OVER_CONFLICT,
  HAND_OVER_REASONS,
  INTERACTION_CONFLICT,
  interactionReasonsFor,
  isAbortError,
  NoAnswerError,
  RpcError,
  TEAM_REVIEW_CLOSED,
} from "@dewee/core";
import { ACCOUNT_CHANGED_CODE, ACCOUNT_HEADER, accountHeaderValue, CLIENT_OUTDATED_CODE } from "@dewee/web-worker/account-header";

export interface BffUser {
  id: string;
  email: string;
  displayName: string;
}

export interface BffSessionInfo {
  signIn: "available" | "unavailable";
  /** The Dewee server this BFF signs in to; null while sign-in is unavailable. */
  issuer: string | null;
  /**
   * Who runs that issuer, as the BFF reports it: Dewee Cloud or a self-hosted server. Only
   * names the server on the sign-in screen; unset (a BFF that does not say) reads as Dewee Cloud.
   */
  issuerKind?: "cloud" | "self-hosted";
  /** `consoleOrigin`: where the server last said its console is; unset when it named none. */
  session: { user: BffUser; expiresAt: string; consoleOrigin?: string } | null;
  csrfToken: string | null;
  /** The origin this deployment serves mini-app views from; null while views are off. The panel validates it again. */
  appViewOrigin: string | null;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Reads `/bff/session`; anything malformed reads as "sign-in unavailable", never as signed in. */
export function parseSessionInfo(v: unknown): BffSessionInfo {
  const appViewOrigin = (isRec(v) && str(v.appViewOrigin)) || null;
  const unavailable: BffSessionInfo = { signIn: "unavailable", issuer: null, session: null, csrfToken: null, appViewOrigin };
  if (!isRec(v) || v.signIn !== "available") return unavailable;
  const issuer = str(v.issuer);
  if (!issuer || !/^https?:\/\/[^/]+$/.test(issuer)) return unavailable;
  const s = isRec(v.session) ? v.session : null;
  const u = s && isRec(s.user) ? s.user : null;
  const id = u ? str(u.id) : undefined;
  const csrf = str(v.csrfToken);
  const consoleOrigin = consoleOriginOf({ console_origin: s?.consoleOrigin });
  const session =
    u && id && csrf
      ? {
          user: { id, email: str(u.email) ?? "", displayName: str(u.displayName) ?? "" },
          expiresAt: str(s?.expiresAt) ?? "",
          ...(consoleOrigin ? { consoleOrigin } : {}),
        }
      : null;
  const issuerKind = v.issuerKind === "self-hosted" ? "self-hosted" : "cloud";
  return { signIn: "available", issuer, issuerKind, session, csrfToken: session ? (csrf ?? null) : null, appViewOrigin };
}

/**
 * The client's error code when the request was not made because this browser's session
 * belongs to another account than the page's. Shared with the desktop host, which fails a
 * request with it when the active account changed while it ran.
 */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";

/** The refusal raised in this page once it knows the account changed: nothing was sent. */
export const accountChangedError = () =>
  new ClientError("account-changed", {
    code: ACCOUNT_CHANGED,
    message: "This page is signed in as another account. Reload the page.",
    retryable: false,
    details: { relayCode: ACCOUNT_CHANGED_CODE },
  });

/** A refused request that is not sent again, because the account it was made for signed out meanwhile. */
const signedOutError = () => new ClientError("sign-in", { code: "UNAUTHENTICATED", message: "Sign in to continue.", retryable: true });

/**
 * A request refused before it had any effect and not sent again, through no fault of the person's.
 * It carries the client's code for a request that never left (`WORKSPACE_UNCONFIRMED` in app-core),
 * so every screen reads it as not sent and safe to try again, never as an unknown outcome.
 */
const notSentError = (retryAfterMs?: number) =>
  new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "Not sent. Try again.", retryable: true, retryAfterMs });

/** The BFF's code for a state-changing request whose CSRF token is not the session's. */
const CSRF_FAILED = "csrf_failed";

/** How long the session read that follows a refused CSRF token may take. */
const TOKEN_READ_MS = 10_000;

/** The client's error code when the BFF refused a request because this page is older than it. */
export const CLIENT_OUTDATED = "CLIENT_OUTDATED";

/** Relay and BFF error codes, mapped to the client's RPC error codes. */
const CODE_MAP: Record<string, string> = {
  unauthenticated: "UNAUTHENTICATED",
  token_expired: "UNAUTHENTICATED",
  token_revoked: "UNAUTHENTICATED",
  session_ended: "UNAUTHENTICATED",
  membership_suspended: "TENANT_ACCESS_REVOKED",
  forbidden: "PERMISSION_DENIED",
  scope_required: "PERMISSION_DENIED",
  origin_not_allowed: "PERMISSION_DENIED",
  csrf_failed: "PERMISSION_DENIED",
  not_found: "NOT_FOUND",
  client_unavailable: "UNAVAILABLE",
  client_api_unavailable: "UNAVAILABLE",
  sign_in_unavailable: "UNAVAILABLE",
  invalid_request: "INVALID_REQUEST",
  unsupported_media_type: "INVALID_REQUEST",
  // The server does not take this kind of file (`details.reason` says why, as a code).
  media_type_refused: "INVALID_REQUEST",
  request_too_large: "REQUEST_TOO_LARGE",
  // A chat file open: the server's own reasons (the relay code stays in `details` for the copy).
  file_forbidden: "PERMISSION_DENIED",
  file_not_found: "NOT_FOUND",
  file_too_large: "REQUEST_TOO_LARGE",
  method_not_allowed: "METHOD_NOT_FOUND",
  rate_limited: "RATE_LIMITED",
  run_in_progress: "SESSION_CONFLICT",
  // An approval no longer takes the decision as asked (`details.reason` says why, as a code).
  approval_conflict: "FAILED_PRECONDITION",
  approval_expired: "FAILED_PRECONDITION",
  // An interaction case no longer takes the decision as asked (`details.reason` says why, and the
  // answer carries the case as it stands), or this person may not see or decide it.
  interaction_conflict: "FAILED_PRECONDITION",
  interaction_forbidden: "PERMISSION_DENIED",
  // A team task left review before the decision arrived (`details.reason` says why, and
  // `details.task` is the task as it stands).
  [TEAM_REVIEW_CLOSED]: "FAILED_PRECONDITION",
  // A setup card that is answered in the console, was answered otherwise, or is being answered now.
  [CONSOLE_REQUIRED]: "FAILED_PRECONDITION",
  response_conflict: "FAILED_PRECONDITION",
  action_in_progress: "FAILED_PRECONDITION",
  // A DevBox that no longer takes the action as asked. The relay code says which of these it is.
  devbox_changed: "FAILED_PRECONDITION",
  devbox_busy: "FAILED_PRECONDITION",
  devbox_tasks_running: "FAILED_PRECONDITION",
  devbox_capacity: "FAILED_PRECONDITION",
  [DEVBOX_NOT_REPEATED]: "FAILED_PRECONDITION",
  // The desktop host's code for the same outcome: the request was not made for this account.
  [ACCOUNT_CHANGED_CODE]: ACCOUNT_CHANGED,
  [CLIENT_OUTDATED_CODE]: CLIENT_OUTDATED,
};

/** Retrying will not help: a feature switched off until an admin turns it on, or a page that must reload. */
const PERMANENTLY_OFF = new Set([
  "client_unavailable",
  "client_api_unavailable",
  "sign_in_unavailable",
  "media_type_refused",
  CLIENT_OUTDATED_CODE,
]);

/** Bounds for a server-requested wait, so a bad value never leaves Retry idle for long. */
export const MIN_RETRY_AFTER_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 300_000;

/**
 * The codes a refused file type gives as `details.reason`; anything else is not passed on.
 * Keep in step with `MEDIA_REFUSAL_REASONS` in the desktop host (apps/desktop/src-tauri/src/auth/api.rs)
 * and `TYPE_REFUSALS` in app-core (packages/app-core/src/features/conversation/use-attachments.ts).
 */
const MEDIA_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  "type_not_allowed",
  "declared_type_mismatch",
  "content_mismatch",
  "macro_content",
  "text_encoding_unsupported",
]);

/**
 * Why a connected source has no usable connection (`source_not_connected`), as the relay names it.
 * Keep in step with `NOT_CONNECTED_REASONS` in the desktop host (apps/desktop/src-tauri/src/auth/api.rs).
 */
const NOT_CONNECTED_REASONS: ReadonlySet<string> = new Set([
  "not_connected",
  "reconnect_required",
  "account_changed",
  "client_changed",
  "owner_authority_lost",
  "scope_missing",
]);

const boundedWait = (ms: number) => Math.min(Math.max(ms, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);

/**
 * `retryAfterHeader` is the answer's `Retry-After` value, read only when the body gives no
 * wait (an edge throttle answers without the BFF's JSON body); only whole seconds are used.
 * Either wait is kept between 1 second and 5 minutes.
 */
export function toRpcError(status: number, body: unknown, retryAfterHeader?: string | null): RpcError {
  const e = isRec(body) && isRec(body.error) ? body.error : {};
  const relayCode = str(e.code) ?? "";
  const message = str(e.message) ?? "";
  // Only a known refusal code is passed on, never the server's text: why a file was refused, why
  // an approval or an interaction case no longer takes the decision as asked, why a case was refused,
  // why a setup card's answer was not handed over, or whether a DevBox action's result is known.
  const given = isRec(e.details) ? str(e.details.reason) : undefined;
  const notConnected = relayCode === "source_not_connected";
  const known = notConnected
    ? NOT_CONNECTED_REASONS
    : APPROVAL_CONFLICT_CODES.has(relayCode)
      ? APPROVAL_CONFLICT_REASONS
      : relayCode === HAND_OVER_CONFLICT
        ? HAND_OVER_REASONS
        : relayCode === DEVBOX_RUNTIME_UNAVAILABLE
          ? DEVBOX_UNAVAILABLE_REASONS
          : (interactionReasonsFor(relayCode) ?? MEDIA_REFUSAL_REASONS);
  const reason = given !== undefined && known.has(given) ? given : undefined;
  // A source with no usable connection also says whether this person can reconnect it.
  const owner = notConnected && isRec(e.details) ? { owner_can_reconnect: e.details.owner_can_reconnect === true } : {};
  // A case conflict answers the case as it stands beside the error; it is passed on for the
  // screen, which rebuilds it from named fields (`interactionConflictCase`) like any other case.
  const conflictCase = relayCode === INTERACTION_CONFLICT && isRec(body) && isRec(body.case) ? body.case : undefined;
  // A closed review answers the task as it stands in its details; the screen rebuilds it the same
  // way (`closedReviewTask`).
  const closedTask = relayCode === TEAM_REVIEW_CLOSED && isRec(e.details) && isRec(e.details.task) ? e.details.task : undefined;
  // A setup card finished in the console says where. The link is untrusted: the screen checks it
  // against the signed-in console before it opens anything.
  const consoleUrl = relayCode === CONSOLE_REQUIRED && isRec(e.details) ? str(e.details.console_url) : undefined;
  const retryAfter =
    typeof e.retry_after_seconds === "number" && e.retry_after_seconds >= 0
      ? boundedWait(e.retry_after_seconds * 1000)
      : retryAfterHeader && /^\d{1,6}$/.test(retryAfterHeader)
        ? boundedWait(Number(retryAfterHeader) * 1000)
        : undefined;
  let code = CODE_MAP[relayCode];
  if (!code) {
    if (status === 401) code = "UNAUTHENTICATED";
    else if (status === 403) code = "PERMISSION_DENIED";
    else if (status === 404) code = "NOT_FOUND";
    else if (status === 429) code = "RATE_LIMITED";
    else if (status >= 500) code = "UNAVAILABLE";
    else if (status === 409) code = "SESSION_CONFLICT";
    else code = "INVALID_REQUEST";
  }
  return new RpcError({
    code,
    message,
    details: relayCode
      ? {
          relayCode,
          ...(reason === undefined ? {} : { reason }),
          ...owner,
          ...(conflictCase === undefined ? {} : { case: conflictCase }),
          ...(closedTask === undefined ? {} : { task: closedTask }),
          ...(consoleUrl === undefined ? {} : { console_url: consoleUrl }),
        }
      : undefined,
    retryAfterMs: retryAfter,
    // The relay never sends a retryable flag; only a switched-off feature is known not to recover by retrying.
    ...(PERMANENTLY_OFF.has(relayCode) ? { retryable: false } : {}),
  });
}

export interface BffClientOptions {
  fetch?: typeof fetch;
  /** Called once a request finds the session gone (any 401). */
  onSessionEnded?: () => void;
  /**
   * Called once when this browser's session is found to belong to another account than the
   * one this page acts for, with that account's display identity (null when it could not be
   * read). From then on the client sends nothing until `forget`.
   */
  onAccountChanged?: (to: BffUser | null) => void;
  /** Called when the BFF refused a request because this page is older than it (`client_outdated`). */
  onClientOutdated?: () => void;
  /** Makes the request an upload is sent with (an `XMLHttpRequest`, which reports upload progress). */
  xhr?: () => XMLHttpRequest;
}

/** What a call carries beyond its method, path and body. */
export interface CallOptions {
  /** A POST that takes one (the connector reconnect): the key of the person's one action, sent again on its Try again. */
  idempotencyKey?: string;
  /** The request signs the account out: work still waiting to be sent again for it is not sent. */
  signsOut?: boolean;
  /**
   * The request goes out at most once: not again after a refused CSRF token (it then fails as not
   * sent, with the new token ready for the next press), and not to wherever a redirect points.
   */
  once?: true;
}

/** How an upload reports and stops. */
export interface UploadOptions {
  signal?: AbortSignal;
  onProgress?: (sent: number, total: number) => void;
}

/** Answer headers an upload reads; the others are never looked at. */
const UPLOAD_HEADERS = ["content-type", "retry-after", ACCOUNT_HEADER] as const;

const abortError = () => new DOMException("The upload was stopped.", "AbortError");

/** The error code of an answer's envelope, read from a copy so the answer itself stays unread. */
async function errorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : null;
  } catch {
    return null;
  }
}

/**
 * Whether the BFF itself refused a request for its CSRF token, which it does before any effect.
 * An answer it relays from the server names the account it is for and is never read as this
 * refusal, whatever its code: it says nothing about what the server did.
 */
const isTokenRefusal = async (res: Response): Promise<boolean> =>
  res.status === 403 && res.headers.get(ACCOUNT_HEADER) === null && (await errorCode(res)) === CSRF_FAILED;

/** `work`, or the signal's own reason as soon as it aborts; the work itself goes on for others waiting on it. */
function orAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export class BffClient {
  private readonly fetchFn: typeof fetch;
  private readonly xhrFn: () => XMLHttpRequest;
  private csrf: string | null = null;
  /** The account this page acts for: bound by the first session read that reports one, until `forget`. */
  private account: string | null = null;
  /** Set once the session is known to belong to another account; every call is then refused here. */
  private changed = false;
  /** Bumped by every `forget`: tells a session read begun before one apart, though the same account is bound again. */
  private forgets = 0;
  /** Bumped by every sign-out this page learns of; a request made before one is never sent again after it. */
  private signOuts = 0;
  /** The session read under way for refused CSRF tokens, which every request refused meanwhile waits for. */
  private readingToken: Promise<void> | null = null;
  onSessionEnded: () => void;
  onAccountChanged: (to: BffUser | null) => void;
  onClientOutdated: () => void;

  constructor(opts: BffClientOptions = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.xhrFn = opts.xhr ?? (() => new XMLHttpRequest());
    this.onSessionEnded = opts.onSessionEnded ?? (() => {});
    this.onAccountChanged = opts.onAccountChanged ?? (() => {});
    this.onClientOutdated = opts.onClientOutdated ?? (() => {});
  }

  /**
   * Names the bound account, so a session read for another account is answered from what the
   * BFF has stored and never makes that account's token refresh.
   */
  private async readSession(signal?: AbortSignal): Promise<BffSessionInfo> {
    const headers: Record<string, string> = {};
    if (this.account !== null) headers[ACCOUNT_HEADER] = accountHeaderValue(this.account);
    const res = await this.fetchFn("/bff/session", { headers, credentials: "same-origin", cache: "no-store", signal });
    if (!res.ok) throw toRpcError(res.status, await res.json().catch(() => null), res.headers.get("retry-after"));
    // A body that stops midway (lost connection, timeout) fails here, as an answer that never came does.
    const body = await res.text();
    let answer: unknown = null;
    try {
      answer = JSON.parse(body);
    } catch (error) {
      // A page (a host without the BFF) offers no sign-in. JSON cut short says nothing about the
      // session, so it is a failed read: taken as an answer, it would show a signed-in person as signed out.
      if (/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) throw error;
    }
    return parseSessionInfo(answer);
  }

  /**
   * Reads who is signed in. A session for another account than the bound one is reported
   * (`onAccountChanged`) and its CSRF token is never kept, so this page cannot act for it.
   */
  async session(signal?: AbortSignal): Promise<BffSessionInfo> {
    const { forgets } = this;
    const info = await this.readSession(signal);
    const user = info.session?.user ?? null;
    // Signed out while the read was under way: it may describe the session that was just ended.
    if (this.changed || this.forgets !== forgets) return info;
    if (user && this.account !== null && user.id !== this.account) {
      this.latch(user);
      return info;
    }
    this.csrf = info.csrfToken;
    if (user) this.account = user.id;
    return info;
  }

  /** True while the last `/bff/session` reported a session and no request found it gone since. */
  get hasSession(): boolean {
    return this.csrf !== null;
  }

  /** True once this browser's session is known to belong to another account than this page's. */
  get accountChanged(): boolean {
    return this.changed;
  }

  /** Drops the session and the account binding (signed out, or the session ended). */
  forget(): void {
    this.csrf = null;
    this.account = null;
    this.changed = false;
    this.forgets += 1;
    this.noteSignOut();
  }

  /** The account is being signed out, here or in another tab: what was refused before is not sent again. */
  noteSignOut(): void {
    this.signOuts += 1;
  }

  /** Stops every further call and reports who is signed in now. Only the first report counts. */
  private latch(to: BffUser | null): void {
    if (this.changed) return;
    this.changed = true;
    this.onAccountChanged(to);
  }

  /**
   * A request was refused, or answered, for another account. Calls stop at once; then the
   * session is read to learn who is signed in now, without keeping its token. A session that
   * is gone altogether ends this one like any other ended session. A session that belongs to
   * this page's account again (the other account signed out and this one back in, between
   * the refusal and the read) is this page's to go on with: its token is taken, as any
   * session read for this account does, and calls resume. Once the account is forgotten, the
   * read says nothing about the one bound since.
   */
  private accountMismatch(): void {
    if (this.changed) return;
    this.changed = true;
    const { forgets } = this;
    this.readSession()
      .then((info) => {
        if (this.forgets !== forgets) return;
        if (!info.session) {
          this.csrf = null;
          this.onSessionEnded();
          return;
        }
        if (this.account !== null && info.session.user.id === this.account) {
          this.csrf = info.csrfToken;
          this.changed = false;
          return;
        }
        this.onAccountChanged(info.session.user);
      })
      .catch(() => {
        if (this.forgets === forgets) this.onAccountChanged(null);
      });
  }

  /**
   * Reads the session again to learn whether it still belongs to this page's account, which
   * another tab may have signed out (and another account in) while this page sat idle.
   * Another account is reported as a change (`session`); no session at all ends this one, as
   * a 401 would. Does nothing before the page is bound, once the change is known, or when the
   * account was forgotten during the read.
   */
  async recheck(signal?: AbortSignal): Promise<void> {
    if (this.changed || this.account === null) return;
    const { forgets } = this;
    const info = await this.session(signal);
    if (info.session || this.changed || this.forgets !== forgets) return;
    this.csrf = null;
    this.onSessionEnded();
  }

  /**
   * Sends a state-changing request, and sends it once more when the BFF refused its CSRF token and
   * the session, read again, is still this page's account's. It is not sent again once the account
   * signed out after it was made (even if the same person is signed in again), its caller cancelled,
   * or the session belongs to someone else or cannot be read. While the page is still signed in it
   * then fails as not sent (`notSentError`): the refusal says nothing ran. `signsOut`: the request is the
   * sign-out itself, which another sign-out does not make unwanted. `once`: the token is read again
   * for the next request, but this one is not sent again; it fails as not sent.
   */
  private async sendRepeatable(
    send: () => Promise<Response>,
    signal?: AbortSignal,
    { signsOut = false, once }: CallOptions = {},
  ): Promise<{ res: Response; repeated: boolean }> {
    const { csrf: token, account, signOuts } = this;
    const res = await send();
    if (account === null || this.changed || !(await isTokenRefusal(res))) return { res, repeated: false };
    const check = () => {
      if (this.changed) throw accountChangedError();
      if (this.csrf === null || this.account !== account) throw signedOutError();
      if (!signsOut && this.signOuts !== signOuts) throw notSentError();
    };
    check();
    // Another read may have brought the new token while the refusal was on its way.
    try {
      if (this.csrf === token) await this.readToken(signal);
    } catch (error) {
      // An ended session also cancels the account's streams; the session is then the reason to give.
      check();
      throw error;
    }
    check();
    if (once) throw notSentError();
    return { res: await send(), repeated: true };
  }

  /**
   * Reads the session because its CSRF token was refused: one read for every request refused
   * meanwhile. It never joins a read made for another reason, which may have been sent before
   * the token changed. A read that fails is not an unknown outcome: what was refused did not run.
   */
  private async readToken(signal?: AbortSignal): Promise<void> {
    this.readingToken ??= this.recheck(AbortSignal.timeout(TOKEN_READ_MS)).finally(() => {
      this.readingToken = null;
    });
    try {
      await orAborted(this.readingToken, signal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw notSentError(error instanceof RpcError ? error.retryAfterMs : undefined);
    }
  }

  /**
   * Raw call; the caller reads the body (streams). Throws `RpcError` for every non-2xx answer,
   * `NoAnswerError` when no answer arrived, and the caller's own `AbortError` unchanged.
   */
  async call(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    options: CallOptions = {},
  ): Promise<Response> {
    if (this.changed) throw accountChangedError();
    if (options.signsOut) this.noteSignOut();
    // Written once, so a request sent again is the same request.
    const payload = method === "POST" || method === "PUT" || method === "PATCH" ? JSON.stringify(body ?? {}) : undefined;
    const send = () => this.sendCall(method, path, payload, signal, options);
    return this.answer(method === "GET" ? await send() : (await this.sendRepeatable(send, signal, options)).res);
  }

  /** Sends one call under the session as it is now; resolves with the raw answer. */
  private async sendCall(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    payload: string | undefined,
    signal: AbortSignal | undefined,
    options: CallOptions,
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.account !== null) headers[ACCOUNT_HEADER] = accountHeaderValue(this.account);
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      headers["content-type"] = "application/json";
      if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
    }
    // Every state change (anything but a GET) carries the CSRF token.
    if (method !== "GET" && this.csrf) headers["x-dewee-csrf"] = this.csrf;
    try {
      return await this.fetchFn(path, {
        method,
        headers,
        body: payload,
        credentials: "same-origin",
        cache: "no-store",
        signal,
        ...(options.once ? { redirect: "error" } : {}),
      });
    } catch (error) {
      // The caller cancelled: not a failure of the request. Anything else (no network, a
      // deadline's TimeoutError) means no answer arrived.
      if (isAbortError(error)) throw error;
      throw new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee is not reachable." });
    }
  }

  /**
   * An answer to a call or an upload: returned when it is this page's and a success; otherwise
   * the matching error, after noting what it says about the session.
   */
  private async answer(res: Response): Promise<Response> {
    // Learned meanwhile that the account changed: whatever came back is not this page's to use.
    if (this.changed) {
      void res.body?.cancel().catch(() => undefined);
      throw accountChangedError();
    }
    // An answer for another account, whatever its status (an error says something about that
    // account too), is discarded unread.
    const owner = res.headers.get(ACCOUNT_HEADER);
    if (owner !== null && this.account !== null && owner !== accountHeaderValue(this.account)) {
      void res.body?.cancel().catch(() => undefined);
      this.accountMismatch();
      throw accountChangedError();
    }
    if (res.ok) return res;
    const err = toRpcError(res.status, await res.json().catch(() => null), res.headers.get("retry-after"));
    if (err.code === ACCOUNT_CHANGED) {
      this.accountMismatch();
      throw err;
    }
    if (err.code === CLIENT_OUTDATED) {
      this.onClientOutdated();
      throw err;
    }
    if (res.status === 401) {
      this.csrf = null;
      this.onSessionEnded();
    }
    throw err;
  }

  /**
   * Uploads one file as a form with a single `file` part, reporting progress as its bytes
   * leave the browser, and resolves with the answer's JSON. Goes with the same account and
   * CSRF headers as `call`, and its answer is checked the same way. All bytes sent is not
   * done: the BFF and the server still store the file before they answer.
   */
  async upload<T = unknown>(path: string, file: Blob, fileName: string, options: UploadOptions = {}): Promise<T> {
    const send = () => this.sendFile(path, file, fileName, options);
    const sent = await this.sendRepeatable(send, options.signal);
    let res = sent.res;
    // The BFF refreshed a refused token, but the file went with the refused call: send it once more.
    // A file goes out twice at most, whatever refused it.
    if (!sent.repeated && res.status === 409 && (await errorCode(res)) === "upload_retry") res = await send();
    res = await this.answer(res);
    try {
      return (await res.json()) as T;
    } catch {
      throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    }
  }

  /** Sends `file` as a form with one `file` part over XHR, for its upload progress; resolves with the raw answer. */
  private sendFile(path: string, file: Blob, fileName: string, { signal, onProgress }: UploadOptions): Promise<Response> {
    if (this.changed) return Promise.reject(accountChangedError());
    if (signal?.aborted) return Promise.reject(abortError());
    const form = new FormData();
    form.append("file", file, fileName);
    const xhr = this.xhrFn();
    return new Promise<Response>((resolve, reject) => {
      const stop = () => xhr.abort();
      const done = () => signal?.removeEventListener("abort", stop);
      xhr.open("POST", path);
      xhr.setRequestHeader("accept", "application/json");
      if (this.account !== null) xhr.setRequestHeader(ACCOUNT_HEADER, accountHeaderValue(this.account));
      if (this.csrf) xhr.setRequestHeader("x-dewee-csrf", this.csrf);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded, e.total);
      };
      xhr.onload = () => {
        done();
        const headers = new Headers();
        for (const name of UPLOAD_HEADERS) {
          const value = xhr.getResponseHeader(name);
          if (value !== null) headers.set(name, value);
        }
        try {
          resolve(new Response(xhr.responseText, { status: xhr.status, headers }));
        } catch {
          // A status a Response cannot carry: no answer this page can read.
          reject(new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee is not reachable." }));
        }
      };
      xhr.onerror = xhr.ontimeout = () => {
        done();
        reject(new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee is not reachable." }));
      };
      xhr.onabort = () => {
        done();
        reject(abortError());
      };
      signal?.addEventListener("abort", stop, { once: true });
      xhr.send(form);
    });
  }

  async json<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    options: CallOptions = {},
  ): Promise<T> {
    const res = await this.call(method, path, body, signal, options);
    try {
      return (await res.json()) as T;
    } catch {
      throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    }
  }
}
