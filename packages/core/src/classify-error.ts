import type { ConnectionState } from "./transport";

/**
 * What a failed request means for the person using the client, and so which next
 * action a screen offers:
 * - signed-out: the session is missing, expired or revoked; sign in again.
 * - denied: signed in, but this account may not do this; ask an owner or admin.
 * - not-member: the account is no longer a member of this workspace; pick another one.
 * - not-found: the thing asked for does not exist, or is not visible to this account.
 * - unsupported: this server does not offer the operation; update or use another server.
 * - invalid: the server refused the request itself; a client bug or a stale form.
 * - rate-limited: too many requests; wait, then try again.
 * - unavailable: the server or one of its dependencies cannot answer right now.
 * - unknown: anything else, including a lost connection with no server answer.
 */
export type ErrorKind =
  | "signed-out"
  | "denied"
  | "not-member"
  | "not-found"
  | "unsupported"
  | "invalid"
  | "rate-limited"
  | "unavailable"
  | "unknown";

export interface ClassifiedError {
  kind: ErrorKind;
  /**
   * Whether sending the same request again can help: the server's flag when it sent
   * one, otherwise the kind's default. Use it for reads, where a needless retry costs
   * nothing. On a read, an unflagged INTERNAL also counts as retryable (see
   * `TRANSIENT_ON_READ`). CHALLENGE_REQUIRED is never retryable, whatever its flag: the
   * flag means "resend with the solved challenge", and this client cannot solve it.
   */
  retryable: boolean;
  /**
   * True only when the server itself flagged the error retryable (and never for
   * CHALLENGE_REQUIRED). A retry that repeats a side effect, such as resending a
   * message or re-applying a decision, must gate on this, not on `retryable`: the
   * kind's default for an unflagged UNAVAILABLE is a guess, and the same code also
   * answers permanent refusals.
   */
  serverRetryable: boolean;
  /** The server's error code, when the error carried one. */
  code?: string;
}

/**
 * What the request that failed did: `read` has no side effect, so asking again is
 * harmless; `effect` changes something, so a retry may repeat it.
 */
export type RequestOperation = "read" | "effect";

/** What the caller knows about the request and the connection that produced the error. */
export interface ClassifyContext {
  /** The transport's state when the error is handled, from `Transport.state()`. */
  connection?: ConnectionState;
  /**
   * What the failed request did; defaults to `effect`, the safe reading: a caller that
   * does not say never gets the read retry rules for a request that changed something.
   * Pass `read` for a request with no side effect. It changes only `retryable`, for
   * codes in `TRANSIENT_ON_READ`. A side effect's retry gates on `serverRetryable`,
   * which this never changes.
   */
  operation?: RequestOperation;
}

/** Used only when the error carries no retryable flag of its own. */
const RETRYABLE_BY_KIND: Readonly<Record<ErrorKind, boolean>> = {
  "signed-out": false,
  denied: false,
  "not-member": false,
  "not-found": false,
  unsupported: false,
  invalid: false,
  "rate-limited": true,
  unavailable: true,
  // An unknown outcome is never retried on the client's own judgement: the server's flag decides.
  unknown: false,
};

/**
 * Gateway WebSocket RPC error codes, plus the client's own UNAUTHENTICATED. Rows
 * without a note are sent on the RPC layer today. A Map, so a code such as
 * "constructor" cannot resolve through the object prototype.
 *
 * PROPOSAL: rows marked "catalog only" are in the Gateway's shared error catalog but
 * were not seen on the RPC layer; their kind follows the catalog's meaning until a
 * published client error catalog confirms it (nextlevelbuilder/dewee#3361).
 */
const KIND_BY_CODE = new Map<string, ErrorKind>([
  // Raised by this client's signed-out transport before any request leaves the app.
  ["UNAUTHENTICATED", "signed-out"],
  // Identity session checks. The connection drops its credential, and the error's
  // details carry a remediation telling the user to confirm or sign in again.
  ["IDENTITY_REQUIRED", "signed-out"],
  ["IDENTITY_LINK_REQUIRED", "signed-out"],
  ["LINK_EXPIRED", "signed-out"],
  ["LINK_REVOKED", "signed-out"],
  // Catalog only.
  ["NOT_PAIRED", "signed-out"],

  // On a request frame the Gateway sends UNAUTHORIZED for a role or resource denial.
  // The same code also answers a refused connect and any request on a connection whose
  // credential was dropped, so it is session-ambiguous: see `SESSION_AMBIGUOUS`.
  // PROPOSAL: a distinct code for an absent or expired session (nextlevelbuilder/dewee#3361).
  ["UNAUTHORIZED", "denied"],
  ["PERMISSION_DENIED", "denied"],
  // Outside what the agent's policy accepts; retrying unchanged will not help.
  ["POLICY_DENIED", "denied"],
  // The account is linked to someone else; only an administrator can resolve it.
  ["IDENTITY_CONFLICT", "denied"],
  // The workspace has not been granted the model provider an agent needs.
  ["resource_grant_provider_not_granted", "denied"],

  // Sent when membership of the workspace is removed, and also when the connection's
  // own credential is no longer valid. Session-ambiguous: see `SESSION_AMBIGUOUS`.
  // PROPOSAL: separate codes for a revoked membership and an expired session
  // (nextlevelbuilder/dewee#3361).
  ["TENANT_ACCESS_REVOKED", "not-member"],

  ["NOT_FOUND", "not-found"],
  // Connect only: the Gateway sends it when the workspace hint on `connect` does not
  // resolve. The UI never calls `connect`, so a relay should translate it rather than
  // forward it; if one does forward it, picking another workspace is the next action.
  ["TENANT_NOT_FOUND", "not-found"],

  ["NOT_IMPLEMENTED", "unsupported"],
  // Catalog only (an HTTP refusal of an outdated client contract).
  ["INCOMPATIBLE_VERSION", "unsupported"],
  // The web client's own: its BFF refused a request from a page older than itself (nothing
  // reached the server). Reloading is the fix, which the page offers.
  ["CLIENT_OUTDATED", "unsupported"],
  // PROPOSAL: the Gateway answers an unknown method with INVALID_REQUEST today, the same
  // code as a malformed request. A distinct "method not supported" code is requested in
  // nextlevelbuilder/dewee#3361; METHOD_NOT_FOUND is this client's placeholder name.
  ["METHOD_NOT_FOUND", "unsupported"],

  // Malformed or unacceptable request, including an unknown method (see above).
  ["INVALID_REQUEST", "invalid"],
  // Connect only: the account has several active workspaces and `connect` chose none.
  // As with TENANT_NOT_FOUND, a relay should translate it rather than forward it.
  ["TENANT_SELECTION_REQUIRED", "invalid"],
  ["REQUEST_TOO_LARGE", "invalid"],
  ["IDEMPOTENCY_KEY_REUSED", "invalid"],
  // Catalog only.
  ["IDEMPOTENCY_KEY_INVALID", "invalid"],

  // RATE_LIMITED arrives with retryAfterMs and retryable: true; RESOURCE_EXHAUSTED may
  // arrive with no flag, and the kind's default treats it as retryable.
  ["RATE_LIMITED", "rate-limited"],
  ["RESOURCE_EXHAUSTED", "rate-limited"],

  // Transient causes usually carry retryable: true. PROPOSAL: UNAVAILABLE is also sent,
  // without a flag, for features this server has not configured; until each code states
  // whether retrying helps (nextlevelbuilder/dewee#3361) an unflagged UNAVAILABLE is
  // treated as transient.
  // The evidence leans further than that: today an unflagged UNAVAILABLE answers both
  // transient store failures and permanent refusals, such as a feature switched off on
  // this server, an approval path this server does not offer, or an operation that
  // needs a person. The retryable default therefore suits reads only; a retry that
  // repeats a side effect gates on `serverRetryable`, the server's own flag.
  ["UNAVAILABLE", "unavailable"],
  ["SOURCE_UNAVAILABLE", "unavailable"],
  // Catalog only.
  ["AGENT_TIMEOUT", "unavailable"],
  // Raised by this client, never sent: a request with side effects held back while the
  // active workspace is being confirmed. Flagged retryable, since it never left the app.
  ["WORKSPACE_UNCONFIRMED", "unavailable"],

  // Deliberately unknown, with the code preserved for the screen that owns the operation:
  // INTERNAL (a server-side failure: the outcome of a side effect is unknown, while a read
  // may be asked again, see `TRANSIENT_ON_READ`), the conflict codes ALREADY_EXISTS,
  // VERSION_CONFLICT, SESSION_CONFLICT, FAILED_PRECONDITION and NOT_LINKED (catalog only;
  // the target's state blocks the call), IDEMPOTENCY_IN_PROGRESS (the first attempt has not
  // settled), CHALLENGE_REQUIRED (an admission challenge this client cannot solve) and
  // CANCELLED (the desktop host's answer to a read this client cancelled; never retried).
]);

/**
 * Codes whose retryable flag asks for something other than resending the same request.
 * CHALLENGE_REQUIRED arrives flagged retryable, meaning "resend with the solved
 * challenge"; the client cannot solve it, so a plain retry would loop on the challenge.
 * CANCELLED is the desktop host's answer to a read this client cancelled itself; the
 * caller already moved on with an `AbortError`, so nothing should resend it.
 */
const NEVER_RETRYABLE = new Set(["CHALLENGE_REQUIRED", "CANCELLED"]);

/**
 * Codes that stay `unknown` but are treated as transient on a read when the server sent
 * no retryable flag. INTERNAL is how the Gateway answers a server-side failure, such as
 * a storage error behind a list; reading again repeats nothing, so it is worth one more
 * try. An explicit `retryable: false` still wins, and a side effect is never retried on
 * this rule: its outcome is unknown and must be reconciled first.
 */
const TRANSIENT_ON_READ = new Set(["INTERNAL"]);

/**
 * Codes whose meaning depends on whether the session still exists. When the transport
 * reports it is signed out, the next action is signing in, not asking an admin.
 *
 * PROPOSAL: this relies on the credential-holding relay reporting `signed-out` once it
 * fails to reconnect. No relay does yet, so until then the first request that fails
 * after an expiry still classifies as denied or not-member (nextlevelbuilder/dewee#3361).
 */
const SESSION_AMBIGUOUS = new Set(["UNAUTHORIZED", "TENANT_ACCESS_REVOKED"]);

interface ErrorFields {
  code: string | undefined;
  retryableFlag: boolean | undefined;
  details: unknown;
}

/**
 * Reads the fields of an `RpcError`, of a copy of one (spread, or from another realm,
 * so `instanceof` fails), or of a plain object with the same shape. Every field is
 * type-checked, whatever the object's class.
 */
function readFields(error: unknown): ErrorFields {
  if (error === null || typeof error !== "object") return { code: undefined, retryableFlag: undefined, details: undefined };
  const fields: { code?: unknown; retryable?: unknown; retryableFlag?: unknown; details?: unknown } = error;
  // An RpcError's `retryable` reads false when no flag was sent; its `retryableFlag`
  // keeps "not sent" as undefined, so it wins whenever the key is present.
  const flag = "retryableFlag" in fields ? fields.retryableFlag : fields.retryable;
  return {
    code: typeof fields.code === "string" && fields.code !== "" ? fields.code : undefined,
    retryableFlag: typeof flag === "boolean" ? flag : undefined,
    details: fields.details,
  };
}

/** True when the error's details tell the user to sign in again, whatever the code. */
function asksToReauthenticate(details: unknown): boolean {
  if (details === null || typeof details !== "object") return false;
  const remediation = (details as { remediation?: unknown }).remediation;
  if (remediation === null || typeof remediation !== "object") return false;
  return (remediation as { action?: unknown }).action === "reauthenticate";
}

/**
 * Turns whatever a transport request rejected with into one client error kind. It
 * accepts an `RpcError`, a plain `{ code, retryable?, details? }` object, or anything
 * else, which is `unknown`. `retryable` is the error's own flag when it carried one,
 * otherwise the kind's default; an unknown code is retryable only when the server said so,
 * except a `TRANSIENT_ON_READ` code on a read. `serverRetryable` is the server's flag
 * alone, for retries that repeat a side effect.
 */
export function classifyError(error: unknown, context: ClassifyContext = {}): ClassifiedError {
  const { code, retryableFlag, details } = readFields(error);
  const { connection, operation = "effect" } = context;
  let kind: ErrorKind = (code !== undefined && KIND_BY_CODE.get(code)) || "unknown";
  if (code !== undefined && SESSION_AMBIGUOUS.has(code) && connection === "signed-out") kind = "signed-out";
  if (asksToReauthenticate(details)) kind = "signed-out";
  const neverRetryable = code !== undefined && NEVER_RETRYABLE.has(code);
  const transientRead = operation === "read" && kind === "unknown" && code !== undefined && TRANSIENT_ON_READ.has(code);
  const retryable = !neverRetryable && (retryableFlag ?? (RETRYABLE_BY_KIND[kind] || transientRead));
  const serverRetryable = !neverRetryable && retryableFlag === true;
  return code === undefined ? { kind, retryable, serverRetryable } : { kind, retryable, serverRetryable, code };
}
