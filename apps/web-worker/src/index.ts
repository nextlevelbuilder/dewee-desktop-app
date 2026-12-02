/** Worker entry: binds the request handler to Cloudflare's assets, Durable Objects and secrets. */
import type { WorkerVars } from "./config";
import { handle } from "./handler";
import { IssuerReadiness } from "./issuer-readiness";
import type { BffSession } from "./session-object";
import type { SessionApi } from "./session-store";

export { BffSession } from "./session-object";

/** One per isolate: a ready issuer is checked again only once its answer expires. */
const readiness = new IssuerReadiness();

export interface Env extends WorkerVars {
  ASSETS: Fetcher;
  SESSIONS: DurableObjectNamespace<BffSession>;
  /** Sign-in starts and callbacks per client address. */
  AUTH_IP_LIMIT: RateLimit;
  /** Sign-in starts and callbacks per pending sign-in cookie. */
  AUTH_PENDING_LIMIT: RateLimit;
  /** Session reads (`/bff/session`, `/bff/api/*`, sign-out) per client address. */
  SESSION_IP_LIMIT: RateLimit;
}

function sessionFor(env: Env, id: string): SessionApi {
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(id));
  return {
    startLogin: (pending) => stub.startLogin(pending),
    takeLogin: (state) => stub.takeLogin(state),
    supersedeLogin: () => stub.supersedeLogin(),
    create: (input) => stub.create(input),
    view: () => stub.view(),
    identity: () => stub.identity(),
    accessToken: () => stub.accessToken(),
    refreshAfterReject: (rejected) => stub.refreshAfterReject(rejected),
    signOut: () => stub.signOut(),
    expire: () => stub.expire(),
    cachedEmptyWorkspaces: () => stub.cachedEmptyWorkspaces(),
    cacheEmptyWorkspaces: (body) => stub.cacheEmptyWorkspaces(body),
    forgetWorkspaces: () => stub.forgetWorkspaces(),
  };
}

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, {
      vars: env,
      limits: { ip: env.AUTH_IP_LIMIT, pending: env.AUTH_PENDING_LIMIT, session: env.SESSION_IP_LIMIT },
      assets: env.ASSETS,
      session: (id) => sessionFor(env, id),
      fetch: (input, init) => fetch(input, init),
      now: Date.now,
      readiness,
    });
  },
} satisfies ExportedHandler<Env>;
