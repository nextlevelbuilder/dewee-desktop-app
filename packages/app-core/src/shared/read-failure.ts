import { type ConnectionState, classifyError, type ErrorKind, isNoAnswer, RpcError } from "@dewee/core";
import { useConnectionState } from "../runtime";

/**
 * The server answered a read, but not in a shape this client understands. Each lane's
 * payload mapper throws a subclass, so a wrong guess about the wire shape surfaces as
 * an error instead of a false "nothing here" state.
 */
export class UnreadableReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableReplyError";
  }
}

/** A failed read as screens explain it: one shared error kind, or a reply this client cannot read. */
export type ReadFailureKind = ErrorKind | "unreadable";

export interface ReadFailure {
  kind: ReadFailureKind;
  /**
   * Whether asking again can help. This is a read, so it follows the shared
   * classifier's `retryable` for a read; nothing here repeats a side effect, so
   * `serverRetryable` is never needed. A side effect's retry must gate on that instead.
   */
  retryable: boolean;
  /** How long the server asked the client to wait before asking again, when it said. */
  retryAfterMs?: number;
  /** Set when no server answer arrived at all (lost connection, timeout), so the words can say so. */
  noAnswer?: true;
}

/**
 * Explains a failed read with the shared classifier (`operation: "read"`). `connection`
 * is the transport's current state, read again whenever the failure is handled or
 * shown, so an ambiguous denial reads as signed out once the transport is signed out,
 * even if it failed while connected. Two rules sit on top:
 * - a reply this client cannot read (`UnreadableReplyError`) will not improve on retry;
 * - a failure that never got a server answer (`isNoAnswer`: a transport's `NoAnswerError`
 *   for a lost connection or a read nobody answered in time, or an error with no code)
 *   may be read again, because a read has no side effect to repeat.
 */
export function readFailure(err: unknown, connection: ConnectionState): ReadFailure {
  if (err instanceof UnreadableReplyError) return { kind: "unreadable", retryable: false };
  const c = classifyError(err, { connection, operation: "read" });
  const noServerAnswer = isNoAnswer(err);
  const retryable = c.retryable || noServerAnswer;
  const wait = err instanceof RpcError ? err.retryAfterMs : undefined;
  const failure: ReadFailure = { kind: c.kind, retryable };
  if (retryable && wait !== undefined) failure.retryAfterMs = wait;
  if (noServerAnswer) failure.noAnswer = true;
  return failure;
}

/**
 * A failed read explained against the transport's current state. The explanation
 * follows that state: a sign-out while a notice is on screen turns an ambiguous denial
 * into "sign in", as the query retry rule does.
 */
export function useReadFailure(error: unknown): ReadFailure {
  return readFailure(error, useConnectionState());
}
