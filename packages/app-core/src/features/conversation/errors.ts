import { type ClientReason, type ConnectionState, clientReasonOf, type ErrorKind, isNoAnswer, RpcError } from "@dewee/core";
import { useT } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { UnreadableReplyError } from "../../shared/read-failure";
import { clientReasonMessages } from "./messages";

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
 * no server answer (`isNoAnswer`) and for one this client wrote itself (`clientReasonOf`):
 * their messages are this client's English, so a screen explains them in the person's
 * language instead (`useFailureReason`).
 */
export function failureReason(error: unknown): string | undefined {
  if (isNoAnswer(error) || clientReasonOf(error)) return undefined;
  return error instanceof RpcError && error.message ? error.message : undefined;
}

/**
 * The words a screen shows for a failure's reason: this client's own reasons in the
 * person's language, otherwise the server's words (`failureReason`).
 */
export function useFailureReason(): (error: unknown) => string | undefined {
  const t = useT(clientReasonMessages);
  return (error) => {
    const own = clientReasonOf(error);
    return own ? t(own) : failureReason(error);
  };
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
): {
  delivery: "failed" | "unknown";
  retryable: boolean;
  reason?: string;
  clientReason?: ClientReason;
  retryAfterMs?: number;
} {
  const c = classifyEffect(error, connection);
  // Held by the client while the active workspace is being confirmed: never sent, safe to send again later.
  if (c.held) return { delivery: "failed", retryable: true };
  // A rate limit's wait holds whether it refused the message or left its outcome unknown
  // (the web relay never flags one retryable): nothing is sent again before it is over.
  const wait = c.kind === "rate-limited" && error instanceof RpcError ? error.retryAfterMs : undefined;
  const waited = wait === undefined ? {} : { retryAfterMs: wait };
  if (connection === "connected" && !c.mayHaveRun && NOT_ACCEPTED.has(c.kind)) {
    const own = clientReasonOf(error);
    return { delivery: "failed", retryable: c.retryable, reason: failureReason(error), ...(own ? { clientReason: own } : {}), ...waited };
  }
  return { delivery: "unknown", retryable: true, ...waited };
}
