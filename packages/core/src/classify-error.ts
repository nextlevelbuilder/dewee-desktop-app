import { type ConnectionState, RpcError } from "./transport";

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
  /** Whether sending the same request again can help. */
  retryable: boolean;
  /** The server's error code, when the error carried one. */
  code?: string;
}

/** What the caller knows about the connection that produced the error. */
export interface ClassifyContext {
  /** The transport's state when the error is handled, from `Transport.state()`. */
  connection?: ConnectionState;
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
  ["TENANT_NOT_FOUND", "not-found"],

  ["NOT_IMPLEMENTED", "unsupported"],
  // Catalog only (an HTTP refusal of an outdated client contract).
  ["INCOMPATIBLE_VERSION", "unsupported"],
  // PROPOSAL: the Gateway answers an unknown method with INVALID_REQUEST today, the same
  // code as a malformed request. A distinct "method not supported" code is requested in
  // nextlevelbuilder/dewee#3361; METHOD_NOT_FOUND is this client's placeholder name.
  ["METHOD_NOT_FOUND", "unsupported"],

  // Malformed or unacceptable request, including an unknown method (see above).
  ["INVALID_REQUEST", "invalid"],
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
  ["UNAVAILABLE", "unavailable"],
  ["SOURCE_UNAVAILABLE", "unavailable"],
  // Catalog only.
  ["AGENT_TIMEOUT", "unavailable"],

  // Deliberately unknown, with the code preserved for the screen that owns the operation:
  // INTERNAL (outcome of a side effect is unknown), the conflict codes ALREADY_EXISTS,
  // VERSION_CONFLICT, SESSION_CONFLICT, FAILED_PRECONDITION and NOT_LINKED (catalog only;
  // the target's state blocks the call), IDEMPOTENCY_IN_PROGRESS (the first attempt has not
  // settled) and CHALLENGE_REQUIRED (an admission challenge this client cannot solve).
]);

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

/** Reads the fields of an `RpcError` or of a plain object with the same shape. */
function readFields(error: unknown): ErrorFields {
  if (error instanceof RpcError) {
    return { code: error.code || undefined, retryableFlag: error.retryableFlag, details: error.details };
  }
  if (error === null || typeof error !== "object") return { code: undefined, retryableFlag: undefined, details: undefined };
  const { code, retryable, details } = error as { code?: unknown; retryable?: unknown; details?: unknown };
  return {
    code: typeof code === "string" && code !== "" ? code : undefined,
    retryableFlag: typeof retryable === "boolean" ? retryable : undefined,
    details,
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
 * otherwise the kind's default; an unknown code is retryable only when the server said so.
 */
export function classifyError(error: unknown, context: ClassifyContext = {}): ClassifiedError {
  const { code, retryableFlag, details } = readFields(error);
  let kind: ErrorKind = (code !== undefined && KIND_BY_CODE.get(code)) || "unknown";
  if (code !== undefined && SESSION_AMBIGUOUS.has(code) && context.connection === "signed-out") kind = "signed-out";
  if (asksToReauthenticate(details)) kind = "signed-out";
  const retryable = retryableFlag ?? RETRYABLE_BY_KIND[kind];
  return code === undefined ? { kind, retryable } : { kind, retryable, code };
}
