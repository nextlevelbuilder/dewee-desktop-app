import type { ClientMethod } from "./protocol";
import { type ConnectionState, Emitter, type RequestOptions, RpcError, type Transport } from "./transport";

export type FixtureHandler = (
  params: unknown,
  emit: (event: string, payload: unknown) => void,
  // Always passed by the transport; optional so a test can call a handler directly.
  options?: RequestOptions,
) => unknown | Promise<unknown>;

const abortError = () => new DOMException("The request was cancelled.", "AbortError");

/**
 * Demo-only transport. It never touches the network and every screen that reads
 * from it shows a DEMO DATA marker. Production builds must not construct it.
 * A request whose `signal` aborts rejects with an `AbortError` at once, as a network
 * transport does; the handler gets the options too.
 */
export function createFixtureTransport(handlers: Partial<Record<ClientMethod, FixtureHandler>>): Transport {
  const events = new Map<string, Emitter<unknown>>();
  const states = new Emitter<ConnectionState>();
  let disposed = false;
  const emit = (event: string, payload: unknown) => events.get(event)?.emit(payload);
  return {
    kind: "fixture",
    async request<T>(method: ClientMethod, params?: unknown, options: RequestOptions = {}): Promise<T> {
      if (disposed) throw new RpcError({ code: "DISPOSED", message: "Transport disposed" });
      const h = handlers[method];
      // Retrying cannot help: demo mode never gains a handler at runtime.
      if (!h) throw new RpcError({ code: "UNAVAILABLE", message: `${method} is not available in demo mode`, retryable: false });
      const { signal } = options;
      if (signal?.aborted) throw abortError();
      const answer = Promise.resolve(h(params, emit, options));
      if (!signal) return (await answer) as T;
      return (await new Promise<unknown>((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
        answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      })) as T;
    },
    subscribe(event, listener) {
      let em = events.get(event);
      if (!em) {
        em = new Emitter();
        events.set(event, em);
      }
      return em.on(listener);
    },
    onState: (l) => states.on(l),
    state: () => (disposed ? "offline" : "connected"),
    dispose() {
      disposed = true;
      for (const e of events.values()) e.clear();
      states.clear();
    },
  };
}
