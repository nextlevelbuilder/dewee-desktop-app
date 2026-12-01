import type { ClientMethod } from "./protocol";
import { type ConnectionState, Emitter, RpcError, type Transport } from "./transport";

export type FixtureHandler = (params: unknown, emit: (event: string, payload: unknown) => void) => unknown | Promise<unknown>;

/**
 * Demo-only transport. It never touches the network and every screen that reads
 * from it shows a DEMO DATA marker. Production builds must not construct it.
 */
export function createFixtureTransport(handlers: Partial<Record<ClientMethod, FixtureHandler>>): Transport {
  const events = new Map<string, Emitter<unknown>>();
  const states = new Emitter<ConnectionState>();
  let disposed = false;
  const emit = (event: string, payload: unknown) => events.get(event)?.emit(payload);
  return {
    kind: "fixture",
    async request<T>(method: ClientMethod, params?: unknown): Promise<T> {
      if (disposed) throw new RpcError({ code: "DISPOSED", message: "Transport disposed" });
      const h = handlers[method];
      // Retrying cannot help: demo mode never gains a handler at runtime.
      if (!h) throw new RpcError({ code: "UNAVAILABLE", message: `${method} is not available in demo mode`, retryable: false });
      return (await h(params, emit)) as T;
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
