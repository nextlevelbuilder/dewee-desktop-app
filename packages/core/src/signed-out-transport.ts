import type { ClientMethod } from "./protocol";
import { Emitter, RpcError, type Transport } from "./transport";

/**
 * Transport for a build that has no signed-in session yet. It never opens a
 * connection: every request fails with an explicit UNAUTHENTICATED error so the
 * UI shows an honest sign-in state instead of empty or fake data.
 */
export function createSignedOutTransport(kind: "desktop" | "web"): Transport {
  const states = new Emitter<"signed-out">();
  return {
    kind,
    async request<T>(method: ClientMethod): Promise<T> {
      throw new RpcError({ code: "UNAUTHENTICATED", message: `Sign in to use ${method}` });
    },
    subscribe: () => () => {},
    onState: (l) => states.on(l),
    state: () => "signed-out",
    dispose: () => states.clear(),
  };
}
