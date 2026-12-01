/** Worker entry: binds the request handler to Cloudflare's assets, Durable Objects and secrets. */
import type { WorkerVars } from "./config";
import { handle } from "./handler";
import type { BffSession } from "./session-object";
import type { SessionApi } from "./session-store";

export { BffSession } from "./session-object";

export interface Env extends WorkerVars {
  ASSETS: Fetcher;
  SESSIONS: DurableObjectNamespace<BffSession>;
}

function sessionFor(env: Env, id: string): SessionApi {
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(id));
  return {
    startLogin: (pending) => stub.startLogin(pending),
    takeLogin: () => stub.takeLogin(),
    create: (input) => stub.create(input),
    view: () => stub.view(),
    accessToken: () => stub.accessToken(),
    refreshAfterReject: (rejected) => stub.refreshAfterReject(rejected),
    signOut: () => stub.signOut(),
    expire: () => stub.expire(),
  };
}

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, {
      vars: env,
      assets: env.ASSETS,
      session: (id) => sessionFor(env, id),
      fetch: (input, init) => fetch(input, init),
      now: Date.now,
    });
  },
} satisfies ExportedHandler<Env>;
