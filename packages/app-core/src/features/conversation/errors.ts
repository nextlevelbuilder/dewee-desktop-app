import { RpcError } from "@dewee/core";
import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";

/** A response whose envelope this client cannot read (a contract change, not "no data"). */
export class WireShapeError extends Error {
  constructor(method: string) {
    super(`${method} returned a response this version cannot read`);
    this.name = "WireShapeError";
  }
}

/**
 * How a failed request should be presented:
 * - denied: the caller has no access; the next action is asking an owner, never retrying.
 * - unreadable: the server answered in a shape this client cannot read; updating is the fix.
 * - retryable: no server answer (network, timeout) or the server says trying again may work.
 * - refused: the server answered no for another reason; its message is the human reason.
 */
export type FailureKind = "denied" | "unreadable" | "retryable" | "refused";

// Codes the Gateway uses for missing authority; shared with the work lane's classifier.
const NO_ACCESS = new Set(["UNAUTHENTICATED", "UNAUTHORIZED", "PERMISSION_DENIED", "POLICY_DENIED", "TENANT_ACCESS_REVOKED"]);

/**
 * Codes that are a definitive server answer to `chat.send`: the message was not accepted.
 * CLIENT_OUTDATED is the web BFF refusing a page older than itself before anything reached
 * the server.
 */
const NOT_ACCEPTED = new Set([...NO_ACCESS, "INVALID_REQUEST", "INVALID_PARAMS", "NOT_FOUND", "BUSY", "RATE_LIMITED", "CLIENT_OUTDATED"]);

export function failureKind(error: unknown): FailureKind {
  if (error instanceof WireShapeError) return "unreadable";
  if (error instanceof RpcError) {
    if (NO_ACCESS.has(error.code)) return "denied";
    return error.retryable ? "retryable" : "refused";
  }
  return "retryable";
}

/** Server-provided reason for a refusal, shown as plain text; undefined for transport failures. */
export function failureReason(error: unknown): string | undefined {
  return error instanceof RpcError && error.message ? error.message : undefined;
}

/** TanStack Query retry policy: one more attempt only when trying again can help. */
export function retryOnce(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && failureKind(error) === "retryable";
}

/**
 * A failed `chat.send` is "failed" only when the server definitively refused it while
 * connected. Anything else (lost connection, timeout, unrecognised error) may have been
 * accepted, so it stays "unknown" and must be reconciled before it is ever sent again.
 */
export function sendFailure(error: unknown, connected: boolean): { delivery: "failed" | "unknown"; retryable: boolean; reason?: string } {
  // Held by the client while the active workspace is being confirmed: never sent, safe to send again later.
  if (error instanceof RpcError && error.code === WORKSPACE_UNCONFIRMED) return { delivery: "failed", retryable: true };
  if (connected && error instanceof RpcError && NOT_ACCEPTED.has(error.code)) {
    return { delivery: "failed", retryable: error.retryable, reason: failureReason(error) };
  }
  return { delivery: "unknown", retryable: true };
}
