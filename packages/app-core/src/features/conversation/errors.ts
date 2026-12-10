import { type ClientReason, type ConnectionState, clientReasonOf, type ErrorKind, RpcError } from "@dewee/core";
import { useT } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { type ReadFailure, UnreadableReplyError } from "../../shared/read-failure";
import { clientReasonMessages, convMessages } from "./messages";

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

/** The web BFF refused a page older than itself (CLIENT_OUTDATED): reloading is the fix. */
function isOutdated(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "CLIENT_OUTDATED";
}

/** A read failure's reason for each kind a screen does not explain on its own. */
const READ_REASON = {
  "not-found": "readNotFound",
  unsupported: "readUnsupported",
  invalid: "readInvalid",
  "rate-limited": "readRateLimited",
} as const satisfies Partial<Record<ReadFailure["kind"], keyof typeof convMessages.en>>;

/**
 * The words a screen adds for why a read failed, always the app's own and in the person's
 * language: this client's own reason (`clientReasonOf`), "reload" for an outdated page, or a
 * line for the failure's kind. Undefined when there is nothing to add beyond the screen's own
 * line. The server's message is never shown: it is usually English and may name internals.
 */
export function useReadReason(): (error: unknown, failure: ReadFailure) => string | undefined {
  const tc = useT(clientReasonMessages);
  const t = useT(convMessages);
  return (error, failure) => {
    const own = clientReasonOf(error);
    if (own) return tc(own);
    if (isOutdated(error)) return t("readOutdated");
    const key = READ_REASON[failure.kind as keyof typeof READ_REASON];
    return key ? t(key) : undefined;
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
const NOT_ACCEPTED_KINDS = ["signed-out", "denied", "not-member", "not-found", "unsupported", "invalid", "rate-limited"] as const;
const NOT_ACCEPTED: ReadonlySet<ErrorKind> = new Set<ErrorKind>(NOT_ACCEPTED_KINDS);
const isNotAccepted = (kind: ErrorKind): kind is (typeof NOT_ACCEPTED_KINDS)[number] => NOT_ACCEPTED.has(kind);

/**
 * Why the server refused a chat turn, as this client explains it in the person's language:
 * the refusal's kind, or "outdated" for the web BFF refusing a page older than itself
 * (CLIENT_OUTDATED), whose next step is a reload. The server's own words are never kept,
 * since they are usually English and may name internals.
 */
export type TurnRefusal = (typeof NOT_ACCEPTED_KINDS)[number] | "outdated";

/**
 * A failed `chat.send`, read with the side-effect rules every lane shares
 * (`classifyEffect`). It is "failed" only when the answer definitively refused it while
 * connected; `retryable` then says whether sending it again can help. Anything else (no
 * answer, a timeout, a server failure such as INTERNAL, an unrecognised code, or a code
 * that cannot say the message was not taken) may have been accepted, so it stays
 * "unknown" and must be reconciled against history before it is ever sent again.
 * `retryAfterMs` is the wait a rate limit asked for before the message is sent again.
 * A refusal says why by `refused` (`TurnRefusal`) or this client's own `clientReason`.
 */
export function sendFailure(
  error: unknown,
  connection: ConnectionState,
): {
  delivery: "failed" | "unknown";
  retryable: boolean;
  refused?: TurnRefusal;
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
  if (connection === "connected" && !c.mayHaveRun && isNotAccepted(c.kind)) {
    // A refusal this client wrote is explained by its own reason; any other by its kind.
    const own = clientReasonOf(error);
    const why = own ? { clientReason: own } : { refused: c.code === "CLIENT_OUTDATED" ? ("outdated" as const) : c.kind };
    return { delivery: "failed", retryable: c.retryable, ...why, ...waited };
  }
  return { delivery: "unknown", retryable: true, ...waited };
}
