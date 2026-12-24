/**
 * Calls to the confidential `dewee-chat-web` client endpoints of the Dewee first-party
 * client contract (`/api/client/v1/auth/*`). The client secret and every token stay in
 * this Worker; results carry only what the session store needs, never a raw upstream body.
 */
import { DEVBOX_CONTROL_SCOPE } from "@dewee/core/devbox-routes";
import { base64url } from "./http";

export const CLIENT_ID = "dewee-chat-web";
/**
 * `work`, `usage`, `knowledge`, `activity` and `connectors` are route group scopes: the server grants
 * each only while its group is on and otherwise leaves it out without an error, so the sign-in
 * works either way.
 */
export const SCOPE = "workspaces chat work usage knowledge activity connectors";
/**
 * `SCOPE` with `devices` (the person's own devices and the grants on them) and `search` (the
 * workspace search), which are route group scopes as well. A server that does not know a scope
 * refuses the whole sign-in naming it, so both are asked only of a server whose check says it knows
 * workspace search (`serverKnowsSearchScope`). The check does not name `devices`; the server
 * learned that scope before it learned `search`, so one that knows `search` knows both.
 */
export const SCOPE_WITH_DEVICES_AND_SEARCH = `${SCOPE} devices search`;
/**
 * `SCOPE_WITH_DEVICES_AND_SEARCH` with `workspace_controls`, which stopping a task also needs. No
 * public answer of a server says it knows this scope, so it is asked only when the page says its
 * signed-in capability read proved it (`WORKSPACE_CONTROLS_PARAM`) and the check also says the
 * server knows workspace search, which every server with this scope does.
 */
export const SCOPE_WITH_WORKSPACE_CONTROLS = `${SCOPE_WITH_DEVICES_AND_SEARCH} workspace_controls`;
/**
 * The DevBox reads' scope, added to whichever scope is asked for, only on a server whose check says
 * it knows it (`serverKnowsDevboxScope`).
 */
export const DEVBOX_SCOPE = "devbox";
/**
 * `DEVBOX_SCOPE` with the scope of waking, sleeping and stopping a DevBox, which the server takes
 * only together with it, on a server whose check says it knows both (`serverKnowsDevboxControlScope`).
 */
export const DEVBOX_SCOPE_WITH_CONTROL = `${DEVBOX_SCOPE} ${DEVBOX_CONTROL_SCOPE}`;
/** The login query flag (`1`) a page sends when the server it was signed in to takes `workspace_controls`. */
export const WORKSPACE_CONTROLS_PARAM = "controls";
export const CALLBACK_PATH = "/bff/auth/callback";
export const CLIENT_API = "/api/client/v1";
/** Upstream token bodies are tiny; anything larger is refused rather than buffered. */
export const MAX_TOKEN_BODY = 16 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

export interface TokenSet {
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken: string;
  /** Epoch ms. */
  refreshExpiresAt: number;
  scope: string;
}

export interface UserIdentity {
  id: string;
  email: string;
  displayName: string;
}

/**
 * - rejected: the upstream refused the grant itself; the sign-in is over. Per the proposed
 *   contract (tracked upstream): a bad or expired code is `invalid_grant` (400); a
 *   refresh token that is unknown is `unauthenticated` (401), expired `token_expired` (401),
 *   and revoked or replayed `token_revoked` (401).
 * - client_auth: the upstream refused this Worker as a client (`invalid_client`,
 *   `unauthorized_client`), a verdict on the client secret, not on the person's grant. Keep the
 *   session: once the secret is fixed, the same refresh token still works.
 * - unavailable: no definitive answer (network, timeout, 5xx, 429, malformed, any other error);
 *   keep state and retry later.
 */
export type TokenResult =
  | { ok: true; tokens: TokenSet }
  | {
      ok: false;
      kind: "rejected" | "client_auth" | "unavailable";
      code: string;
      /** Set when the upstream refused (400 or 401) with a code this client does not know. */
      unrecognised?: true;
    };

/** Error codes known to the client contract, which may appear in a log line as they are. */
const KNOWN_CODES = new Set([
  // OAuth 2.0 token and revocation errors (RFC 6749 section 5.2, RFC 7009).
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "unsupported_token_type",
  // Client relay codes of the proposed upstream contract.
  "unauthenticated",
  "token_expired",
  "token_revoked",
  "membership_suspended",
  "forbidden",
  "scope_required",
  "not_found",
  "client_unavailable",
  "rate_limited",
  "run_in_progress",
  // This Worker's own.
  "upstream_unreachable",
  "upstream_timeout",
  "upstream_invalid",
  "not_configured",
  "account_changed",
  "client_outdated",
]);

/**
 * The upstream error code as it may appear in a log line: a known contract code or
 * `http_<status>` as it is, anything else as `other`. Upstream text never reaches the logs.
 */
export function loggableCode(code: string): string {
  return KNOWN_CODES.has(code) || /^http_\d{3}$/.test(code) ? code : "other";
}

/** Error codes that refuse the grant (the sign-in is over), as the upstream sends them on 400 or 401. */
const GRANT_REFUSED = new Set(["invalid_grant", "unauthenticated", "token_expired", "token_revoked"]);
/** Error codes that refuse the client's own authentication (unknown client 400, wrong secret 401). */
const CLIENT_REFUSED = new Set(["invalid_client", "unauthorized_client"]);

export interface TokenClient {
  exchange(code: string, codeVerifier: string): Promise<TokenResult>;
  refresh(refreshToken: string): Promise<TokenResult>;
  /** Revokes the whole sign-in. True only when the upstream confirmed it. */
  revoke(token: string): Promise<boolean>;
  me(accessToken: string): Promise<UserIdentity | null>;
}

export interface ClientConfig {
  /** Issuer origin, e.g. `https://<issuer>`; never a path. */
  issuer: string;
  clientSecret: string;
  /** Exact registered redirect URI. */
  redirectUri: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export function redirectUriFor(appOrigin: string): string {
  return `${appOrigin}${CALLBACK_PATH}`;
}

/** PKCE S256 challenge for a verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizeUrl(issuer: string, redirectUri: string, state: string, challenge: string, scope = SCOPE): string {
  const url = new URL("/oauth/client/authorize", issuer);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("scope", scope);
  return url.toString();
}

/**
 * Reads a small JSON body, or null when it is missing, too large, cut short or not JSON. The
 * size limit holds while the body streams: reading stops at `MAX_TOKEN_BODY` bytes, so a body
 * of undeclared length is never buffered whole.
 */
export async function readJson(res: Response): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (!res.body) return null;
  if (declared > MAX_TOKEN_BODY) {
    void res.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_TOKEN_BODY) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  if (size === 0) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

/** The error code of a contract error body (`{"error":"code"}` or `{"error":{"code"}}`), or "". */
export function errorCode(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const raw = body as { error?: unknown };
  if (typeof raw.error === "string") return raw.error;
  if (typeof raw.error === "object" && raw.error !== null) {
    const code = (raw.error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096;
const isPositive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

function parseTokens(body: unknown, now: number): TokenSet | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!isStr(b.access_token) || !isStr(b.refresh_token) || !isPositive(b.expires_in) || !isPositive(b.refresh_expires_in)) return null;
  if (typeof b.token_type !== "string" || b.token_type.toLowerCase() !== "bearer") return null;
  return {
    accessToken: b.access_token,
    accessExpiresAt: now + b.expires_in * 1000,
    refreshToken: b.refresh_token,
    refreshExpiresAt: now + b.refresh_expires_in * 1000,
    scope: typeof b.scope === "string" ? b.scope : SCOPE,
  };
}

export function createTokenClient(config: ClientConfig): TokenClient {
  const doFetch = config.fetch ?? fetch;
  const now = config.now ?? Date.now;

  const post = async (path: string, body: Record<string, string>): Promise<Response | null> => {
    try {
      return await doFetch(new URL(`${CLIENT_API}${path}`, config.issuer).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return null;
    }
  };

  const tokenCall = async (path: string, body: Record<string, string>): Promise<TokenResult> => {
    const res = await post(path, body);
    if (!res) return { ok: false, kind: "unavailable", code: "upstream_unreachable" };
    const json = await readJson(res);
    if (res.ok) {
      const tokens = parseTokens(json, now());
      return tokens ? { ok: true, tokens } : { ok: false, kind: "unavailable", code: "upstream_invalid" };
    }
    const code = errorCode(json) || `http_${res.status}`;
    // Only a refusal of the grant ends the sign-in. A refusal of the client (a wrong or rotated
    // secret) and anything unrecognised keep it, so a configuration error never signs people out.
    const refused = res.status === 400 || res.status === 401;
    if (refused && GRANT_REFUSED.has(code)) return { ok: false, kind: "rejected", code };
    if (refused && CLIENT_REFUSED.has(code)) return { ok: false, kind: "client_auth", code };
    return refused ? { ok: false, kind: "unavailable", code, unrecognised: true } : { ok: false, kind: "unavailable", code };
  };

  return {
    exchange: (code, codeVerifier) =>
      tokenCall("/auth/exchange", {
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: config.redirectUri,
        client_id: CLIENT_ID,
        client_secret: config.clientSecret,
      }),
    refresh: (refreshToken) =>
      tokenCall("/auth/refresh", { refresh_token: refreshToken, client_id: CLIENT_ID, client_secret: config.clientSecret }),
    async revoke(token) {
      const res = await post("/auth/revoke", {
        token,
        client_id: CLIENT_ID,
        client_secret: config.clientSecret,
        token_type_hint: "refresh_token",
      });
      if (!res?.ok) return false;
      const json = await readJson(res);
      return typeof json === "object" && json !== null && (json as { revoked?: unknown }).revoked === true;
    },
    async me(accessToken) {
      let res: Response;
      try {
        res = await doFetch(new URL(`${CLIENT_API}/me`, config.issuer).toString(), {
          headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
      } catch {
        return null;
      }
      if (!res.ok) return null;
      const json = await readJson(res);
      if (typeof json !== "object" || json === null) return null;
      const user = (json as { user?: unknown }).user;
      if (typeof user !== "object" || user === null) return null;
      const u = user as Record<string, unknown>;
      if (!isStr(u.id)) return null;
      return {
        id: u.id,
        email: typeof u.email === "string" ? u.email : "",
        displayName: typeof u.display_name === "string" ? u.display_name : "",
      };
    },
  };
}
