/**
 * Same-origin calls to the chat web BFF (`/bff/*`). The browser holds no token: the
 * HttpOnly session cookie travels with each request, and state-changing requests add
 * the CSRF token the BFF handed out in `/bff/session`. Errors become `RpcError`s with
 * the client's error codes, so `classifyError` explains them like any other failure.
 */
import { isAbortError, NoAnswerError, RpcError } from "@dewee/core";

export interface BffUser {
  id: string;
  email: string;
  displayName: string;
}

export interface BffSessionInfo {
  signIn: "available" | "unavailable";
  /** The Dewee server this BFF signs in to; null while sign-in is unavailable. */
  issuer: string | null;
  session: { user: BffUser; expiresAt: string } | null;
  csrfToken: string | null;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Reads `/bff/session`; anything malformed reads as "sign-in unavailable", never as signed in. */
export function parseSessionInfo(v: unknown): BffSessionInfo {
  const unavailable: BffSessionInfo = { signIn: "unavailable", issuer: null, session: null, csrfToken: null };
  if (!isRec(v) || v.signIn !== "available") return unavailable;
  const issuer = str(v.issuer);
  if (!issuer || !/^https?:\/\/[^/]+$/.test(issuer)) return unavailable;
  const s = isRec(v.session) ? v.session : null;
  const u = s && isRec(s.user) ? s.user : null;
  const id = u ? str(u.id) : undefined;
  const csrf = str(v.csrfToken);
  const session =
    u && id && csrf
      ? { user: { id, email: str(u.email) ?? "", displayName: str(u.displayName) ?? "" }, expiresAt: str(s?.expiresAt) ?? "" }
      : null;
  return { signIn: "available", issuer, session, csrfToken: session ? (csrf ?? null) : null };
}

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
  request_too_large: "REQUEST_TOO_LARGE",
  method_not_allowed: "METHOD_NOT_FOUND",
  rate_limited: "RATE_LIMITED",
  run_in_progress: "SESSION_CONFLICT",
};

/** Feature switched off for this server or workspace: retrying will not help until an admin turns it on. */
const PERMANENTLY_OFF = new Set(["client_unavailable", "client_api_unavailable", "sign_in_unavailable"]);

/** Bounds for a server-requested wait, so a bad value never leaves Retry idle for long. */
export const MIN_RETRY_AFTER_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 300_000;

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
    details: relayCode ? { relayCode } : undefined,
    retryAfterMs: retryAfter,
    // The relay never sends a retryable flag; only a switched-off feature is known not to recover by retrying.
    ...(PERMANENTLY_OFF.has(relayCode) ? { retryable: false } : {}),
  });
}

export interface BffClientOptions {
  fetch?: typeof fetch;
  /** Called once a request finds the session gone (any 401). */
  onSessionEnded?: () => void;
}

export class BffClient {
  private readonly fetchFn: typeof fetch;
  private csrf: string | null = null;
  onSessionEnded: () => void;

  constructor(opts: BffClientOptions = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.onSessionEnded = opts.onSessionEnded ?? (() => {});
  }

  async session(signal?: AbortSignal): Promise<BffSessionInfo> {
    const res = await this.fetchFn("/bff/session", { credentials: "same-origin", cache: "no-store", signal });
    if (!res.ok) throw toRpcError(res.status, await res.json().catch(() => null), res.headers.get("retry-after"));
    const info = parseSessionInfo(await res.json().catch(() => null));
    this.csrf = info.csrfToken;
    return info;
  }

  /** True while the last `/bff/session` reported a session and no request found it gone since. */
  get hasSession(): boolean {
    return this.csrf !== null;
  }

  forget(): void {
    this.csrf = null;
  }

  /**
   * Raw call; the caller reads the body (streams). Throws `RpcError` for every non-2xx answer,
   * `NoAnswerError` when no answer arrived, and the caller's own `AbortError` unchanged.
   */
  async call(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (method === "POST") {
      headers["content-type"] = "application/json";
      if (this.csrf) headers["x-dewee-csrf"] = this.csrf;
    }
    let res: Response;
    try {
      res = await this.fetchFn(path, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
    } catch (error) {
      // The caller cancelled: not a failure of the request. Anything else (no network, a
      // deadline's TimeoutError) means no answer arrived.
      if (isAbortError(error)) throw error;
      throw new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee is not reachable." });
    }
    if (res.ok) return res;
    const err = toRpcError(res.status, await res.json().catch(() => null), res.headers.get("retry-after"));
    if (res.status === 401) {
      this.csrf = null;
      this.onSessionEnded();
    }
    throw err;
  }

  async json<T = unknown>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.call(method, path, body, signal);
    try {
      return (await res.json()) as T;
    } catch {
      throw new RpcError({ code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    }
  }
}
