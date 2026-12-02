import { type ConnectionState, type ErrorKind, isNoAnswer, RpcError } from "@dewee/core";
import { classifyEffect } from "../../shared/effect-failure";
import { UnreadableReplyError } from "../../shared/read-failure";

/**
 * A response whose envelope this client cannot read (a contract change, not "no data").
 * The shared read rule explains it as unreadable and never retries it.
 */
export class WireShapeError extends UnreadableReplyError {
  constructor(method: string) {
    super(`${method} returned a response this version cannot read`);
    this.name = "WireShapeError";
  }
}

/**
 * Server-provided reason for a refusal, shown as plain text. Undefined for a failure with
 * no server answer (`isNoAnswer`): its message was written by this client, in English, so
 * the screen says "no answer came" in the person's language instead.
 */
export function failureReason(error: unknown): string | undefined {
  if (isNoAnswer(error)) return undefined;
  return error instanceof RpcError && error.message ? error.message : undefined;
}

/**
 * Kinds that are a definitive refusal of `chat.send`: the server (or this client, before
 * sending) did not accept the message. A rate limit is one only when the server flagged it
 * retryable, which says nothing was done (`classifyEffect` reads an unflagged one as
 * `mayHaveRun`); sending the message again after the wait is then safe. CLIENT_OUTDATED
 * ("unsupported") is the web BFF refusing a page older than itself before anything
 * reached the server.
 */
const NOT_ACCEPTED: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  "signed-out",
  "denied",
  "not-member",
  "not-found",
  "unsupported",
  "invalid",
  "rate-limited",
]);

/**
 * A failed `chat.send`, read with the side-effect rules every lane shares
 * (`classifyEffect`). It is "failed" only when the answer definitively refused it while
 * connected; `retryable` then says whether sending it again can help. Anything else (no
 * answer, a timeout, a server failure such as INTERNAL, an unrecognised code, or a code
 * that cannot say the message was not taken) may have been accepted, so it stays
 * "unknown" and must be reconciled against history before it is ever sent again.
 * `retryAfterMs` is the wait a rate limit asked for before the message is sent again.
 */
export function sendFailure(
  error: unknown,
  connection: ConnectionState,
): { delivery: "failed" | "unknown"; retryable: boolean; reason?: string; retryAfterMs?: number } {
  const c = classifyEffect(error, connection);
  // Held by the client while the active workspace is being confirmed: never sent, safe to send again later.
  if (c.held) return { delivery: "failed", retryable: true };
  if (connection === "connected" && !c.mayHaveRun && NOT_ACCEPTED.has(c.kind)) {
    const failed = { delivery: "failed" as const, retryable: c.retryable, reason: failureReason(error) };
    const wait = error instanceof RpcError ? error.retryAfterMs : undefined;
    return c.kind === "rate-limited" && c.retryable && wait !== undefined ? { ...failed, retryAfterMs: wait } : failed;
  }
  return { delivery: "unknown", retryable: true };
}
