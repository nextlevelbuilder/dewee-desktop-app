/**
 * Start-up probe for the Worker BFF. Sign-in is offered only when the BFF reports it
 * available; otherwise (no BFF, sign-in switched off, network failure) the caller keeps
 * its signed-out or demo parts, and the sign-in screen explains what is unavailable.
 */
import type { SignInAdapter } from "@dewee/app-core";
import { type Capabilities, createCapabilities, type Transport } from "@dewee/core";
import { BffClient } from "./bff-client";
import { BffSignInAdapter, type Navigator } from "./bff-sign-in-adapter";
import { BffTransport } from "./bff-transport";

const PROBE_TIMEOUT_MS = 5_000;

/** Features the first-party client relay serves; everything else stays gated. */
export const BFF_CAPABILITIES = createCapabilities({ chat: "live", agents: "live", sessions: "live" }, "gated");

export interface BffParts {
  adapter: SignInAdapter;
  parts: { transport: Transport; capabilities: Capabilities };
}

export interface BffBootOptions {
  fetch?: typeof fetch;
  nav: Navigator;
}

export async function loadBffParts(opts: BffBootOptions): Promise<BffParts | null> {
  const client = new BffClient({ fetch: opts.fetch });
  let info: Awaited<ReturnType<BffClient["session"]>>;
  try {
    info = await client.session(AbortSignal.timeout(PROBE_TIMEOUT_MS));
  } catch {
    return null;
  }
  if (info.signIn !== "available" || !info.issuer) return null;
  const adapter = new BffSignInAdapter(client, info.issuer, opts.nav);
  const transport = new BffTransport(client, adapter);
  adapter.onChange((session) => transport.sessionChanged(session.status === "signed-in"));
  await adapter.restore(info, AbortSignal.timeout(PROBE_TIMEOUT_MS)).catch(() => undefined);
  return { adapter, parts: { transport, capabilities: BFF_CAPABILITIES } };
}

/** The in-app page sign-in returns to: where the session observer sent the user from, else home. */
export function browserNavigator(): Navigator {
  return {
    assign: (url) => window.location.assign(url),
    returnPath() {
      const from = (window.history.state as { usr?: { from?: unknown } } | null)?.usr?.from;
      return typeof from === "string" && from.startsWith("/") && !from.startsWith("//") ? from : "/";
    },
  };
}
