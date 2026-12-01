/**
 * Start-up probe for the Worker BFF. Sign-in is offered only when the BFF reports it
 * available. A BFF that is missing or has sign-in switched off is `unavailable`: the app
 * keeps its signed-out or demo parts and the sign-in screen explains it. A BFF that does
 * not answer usefully (offline, timeout, server error, edge refusal) is `unreachable`, which the boot sequence
 * retries instead of guessing a signed-out state.
 */
import type { SignInAdapter } from "@dewee/app-core";
import { type Capabilities, createCapabilities, RpcError, type Transport } from "@dewee/core";
import { safeReturnPath } from "@dewee/web-worker/return-path";
import { BffClient } from "./bff-client";
import { type BffAdapterOptions, BffSignInAdapter, type Navigator, WORKSPACE_READ_MS } from "./bff-sign-in-adapter";
import { BffTransport } from "./bff-transport";

/** Features the first-party client relay serves; everything else stays gated. */
export const BFF_CAPABILITIES = createCapabilities({ chat: "live", agents: "live", sessions: "live" }, "gated");

export interface BffParts {
  adapter: BffSignInAdapter & SignInAdapter;
  parts: { transport: Transport; capabilities: Capabilities };
}

export type BffProbe = { status: "ready"; bff: BffParts } | { status: "unavailable" } | { status: "unreachable" };

export interface BffBootOptions extends BffAdapterOptions {
  fetch?: typeof fetch;
  nav: Navigator;
  /** How long `/bff/session` may take. */
  timeoutMs: number;
}

/**
 * Only a 404 says the BFF is missing. Anything else (no answer, timeout, a server error,
 * or an edge refusal or throttle such as 403 or 429) says nothing about the session, so
 * it is retried rather than read as signed out.
 */
function unreachable(error: unknown): boolean {
  return !(error instanceof RpcError) || error.code !== "NOT_FOUND";
}

export async function probeBff(opts: BffBootOptions): Promise<BffProbe> {
  const client = new BffClient({ fetch: opts.fetch });
  let info: Awaited<ReturnType<BffClient["session"]>>;
  try {
    info = await client.session(AbortSignal.timeout(opts.timeoutMs));
  } catch (error) {
    return { status: unreachable(error) ? "unreachable" : "unavailable" };
  }
  if (info.signIn !== "available" || !info.issuer) return { status: "unavailable" };
  const adapter = new BffSignInAdapter(client, info.issuer, opts.nav, opts);
  const transport = new BffTransport(client, adapter);
  adapter.onChange((session) => transport.sessionChanged(session.status === "signed-in"));
  await adapter.restore(info, AbortSignal.timeout(WORKSPACE_READ_MS)).catch(() => undefined);
  return { status: "ready", bff: { adapter, parts: { transport, capabilities: BFF_CAPABILITIES } } };
}

/** The in-app page sign-in returns to: where the session observer sent the user from, else home. */
export function browserNavigator(): Navigator {
  return {
    assign: (url) => window.location.assign(url),
    returnPath() {
      const from = (window.history.state as { usr?: { from?: unknown } } | null)?.usr?.from;
      // The Worker checks `return_to` again; this keeps an unsafe path from being sent at all.
      return typeof from === "string" ? safeReturnPath(from) : "/";
    },
  };
}
