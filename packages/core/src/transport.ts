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
 * Platform-neutral transport to the Dewee Gateway. Implementations never expose
 * credentials to UI code: desktop delegates to the Rust host over allowlisted IPC,
 * web delegates to the same-origin BFF, and the fixture transport serves labelled
 * demo data with no network access.
 */
export interface Transport {
  readonly kind: "desktop" | "web" | "fixture";
  request<T = unknown>(method: ClientMethod, params?: unknown): Promise<T>;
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
