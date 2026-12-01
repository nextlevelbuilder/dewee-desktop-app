import type { ClientMethod, ErrorShape } from "./protocol";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "signed-out";

export class RpcError extends Error {
  readonly code: string;
  /** True only when the error said so; a missing flag reads as false. */
  readonly retryable: boolean;
  /**
   * The error's own retryable flag, or undefined when it carried none. The Gateway
   * omits the flag unless it is true, so `classifyError` needs to tell "not sent"
   * apart from an explicit false.
   */
  readonly retryableFlag: boolean | undefined;
  /** Structured server context, such as a remediation; never shown to users as is. */
  readonly details: unknown;
  constructor(err: ErrorShape) {
    super(err.message);
    this.name = "RpcError";
    this.code = err.code;
    this.retryable = err.retryable ?? false;
    this.retryableFlag = err.retryable;
    this.details = err.details;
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
