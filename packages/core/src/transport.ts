import type { ClientMethod, ErrorShape } from "./protocol";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "signed-out";

/**
 * A Gateway error as the client sees it. Relays build it from JSON they did not
 * author, so the constructor keeps only well-typed fields: a non-string code becomes
 * "" (no code), and a malformed flag, details or retry delay is dropped.
 *
 * Relay contract: a relay passes `retryable` through only when the Gateway sent it,
 * and never fills in a default false. The Gateway omits the flag unless it is true,
 * and an explicit false overrides the retryable default of kinds such as
 * `unavailable` and `rate-limited`, so a defaulted false would make every unflagged
 * error of those kinds non-retryable. `toJSON` keeps that distinction when an
 * `RpcError` is serialised again.
 */
export class RpcError extends Error {
  /** The server's error code, or "" when the error carried no string code. */
  readonly code: string;
  /** True only when the error said so; a missing flag reads as false. */
  readonly retryable: boolean;
  /**
   * The error's own retryable flag, or undefined when it carried none. The Gateway
   * omits the flag unless it is true, so `classifyError` needs to tell "not sent"
   * apart from an explicit false. Copies made by spreading keep this key, and
   * `classifyError` reads it in preference to the coerced `retryable`.
   */
  readonly retryableFlag: boolean | undefined;
  /** Structured server context, such as a remediation; never shown to users as is. */
  readonly details: object | undefined;
  /** How long the server asked the client to wait before retrying, when it said so. */
  readonly retryAfterMs: number | undefined;
  constructor(err: ErrorShape) {
    // The declared type is what a relay promises; JSON can still carry anything.
    const raw: { readonly [K in keyof ErrorShape]?: unknown } = err;
    super(typeof raw.message === "string" ? raw.message : "");
    this.name = "RpcError";
    this.code = typeof raw.code === "string" ? raw.code : "";
    this.retryableFlag = typeof raw.retryable === "boolean" ? raw.retryable : undefined;
    this.retryable = this.retryableFlag ?? false;
    this.details = typeof raw.details === "object" && raw.details !== null ? raw.details : undefined;
    this.retryAfterMs =
      typeof raw.retryAfterMs === "number" && Number.isFinite(raw.retryAfterMs) && raw.retryAfterMs >= 0 ? raw.retryAfterMs : undefined;
  }

  /** The wire shape, with `retryable` and the optional fields present only when the error carried them. */
  toJSON(): ErrorShape {
    const shape: ErrorShape = { code: this.code, message: this.message };
    if (this.retryableFlag !== undefined) shape.retryable = this.retryableFlag;
    if (this.details !== undefined) shape.details = this.details;
    if (this.retryAfterMs !== undefined) shape.retryAfterMs = this.retryAfterMs;
    return shape;
  }
}

/**
 * A request that got no answer from the server: it could not be reached, the connection
 * was lost, or no answer came in time. Unlike a server's own error, it says nothing about
 * the request: a read may simply be asked again, while a side effect's outcome is unknown.
 * It keeps the code a transport gives it (UNAVAILABLE by default), so `classifyError`
 * reads it as before; `isNoAnswer` is how a screen tells it apart from a server answer.
 */
export class NoAnswerError extends RpcError {
  constructor(err: ErrorShape = { code: "UNAVAILABLE", message: "No answer from the server." }) {
    super(err);
    this.name = "NoAnswerError";
  }
}

/** Why this client failed a request itself, named so each screen explains it in the person's language. */
export const CLIENT_REASONS = [
  "sign-in",
  "no-workspace",
  "account-changed",
  "unexpected-answer",
  "unreadable-answer",
  "closed-early",
  "incomplete-request",
  "new-conversation-unavailable",
  "not-on-web",
  "files-used",
] as const;
export type ClientReason = (typeof CLIENT_REASONS)[number];
const clientReasons: ReadonlySet<string> = new Set(CLIENT_REASONS);

/**
 * A failure this client wrote itself, not a server's words. Its `message` is English, for
 * logs only; a screen shows its own localized copy for `clientReason` (`clientReasonOf`).
 * It keeps the code it is given, so `classifyError` reads it like any other `RpcError`.
 */
export class ClientError extends RpcError {
  readonly clientReason: ClientReason;
  constructor(clientReason: ClientReason, err: ErrorShape) {
    super(err);
    this.name = "ClientError";
    this.clientReason = clientReason;
  }
}

/**
 * The reason of a failure this client wrote (`ClientError`), or undefined for any other
 * error. A copy made by spreading still counts: the reason is an own field.
 */
export function clientReasonOf(err: unknown): ClientReason | undefined {
  const reason = typeof err === "object" && err !== null ? (err as { clientReason?: unknown }).clientReason : undefined;
  return typeof reason === "string" && clientReasons.has(reason) ? (reason as ClientReason) : undefined;
}

/** True when `err` is a caller's cancellation (an `AbortError`), not a failure of the request. */
export function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}

/**
 * True when a request got no server answer: a `NoAnswerError` from a transport, or any
 * other failure that carries no error code and is not an `RpcError` (a lost connection
 * in a transport that does not mark it yet). A caller's cancellation is not one.
 */
export function isNoAnswer(err: unknown): boolean {
  if (err instanceof NoAnswerError) return true;
  if (err instanceof RpcError || isAbortError(err)) return false;
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code !== "string" || code === "";
}

/** How a caller asks for one request. */
export interface RequestOptions {
  /**
   * Stops the request: the transport cancels it where it can and rejects with an
   * `AbortError`. Pass it only for reads; a side effect that was sent cannot be withdrawn.
   */
  signal?: AbortSignal;
  /**
   * The request follows a person's explicit action (a Try again press), so the answer
   * must not come from a short-lived cache a transport keeps in front of the server.
   */
  fresh?: boolean;
  /**
   * A read the client makes on its own in the background (a status re-check): its caller owns
   * the backoff, so it is never retried for it, and its outcome never raises an app-wide state
   * (a rate-limit banner, a degraded area) the person did not ask for.
   */
  background?: boolean;
  /**
   * `chat.media.upload` only: called as the file's bytes leave this device, with the bytes
   * sent so far and the total. All bytes sent is not done: the upload is done when the
   * request resolves with the server's reference.
   */
  onProgress?: (sent: number, total: number) => void;
}

/**
 * Platform-neutral transport to the Dewee Gateway. Implementations never expose
 * credentials to UI code: desktop delegates to the Rust host over allowlisted IPC,
 * web delegates to the same-origin BFF, and the fixture transport serves labelled
 * demo data with no network access.
 */
export interface Transport {
  readonly kind: "desktop" | "web" | "fixture";
  request<T = unknown>(method: ClientMethod, params?: unknown, options?: RequestOptions): Promise<T>;
  subscribe(event: string, listener: (payload: unknown) => void): () => void;
  onState(listener: (state: ConnectionState) => void): () => void;
  state(): ConnectionState;
  dispose(): void;
}

/** Small typed event emitter shared by transports. */
export class Emitter<T> {
  private listeners = new Set<(v: T) => void>();
  on(fn: (v: T) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(v: T): void {
    for (const fn of this.listeners) fn(v);
  }
  clear(): void {
    this.listeners.clear();
  }
}
