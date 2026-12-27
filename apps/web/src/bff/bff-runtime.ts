/**
 * Start-up probe for the Worker BFF. Sign-in is offered only when the BFF reports it
 * available. A BFF that is missing or has sign-in switched off is `unavailable`: the app
 * keeps its signed-out or demo parts and the sign-in screen explains it. A BFF that does
 * not answer usefully (offline, timeout, server error, edge refusal) is `unreachable`, which the boot sequence
 * retries instead of guessing a signed-out state. A throttled BFF (429) is `busy`: it is
 * reachable, so the page says it is busy and retries after the wait it asked for.
 */
import type { Runtime, SignInAdapter } from "@dewee/app-core";
import {
  type Capabilities,
  createServerCapabilities,
  RpcError,
  recheckOnRefusal,
  type ServerCapabilities,
  type Transport,
} from "@dewee/core";
import { safeReturnPath } from "@dewee/web-worker/return-path";
import { BffClient } from "./bff-client";
import { type BffAdapterOptions, BffSignInAdapter, type Navigator, WORKSPACE_READ_MS } from "./bff-sign-in-adapter";
import { BffTransport } from "./bff-transport";

export interface BffParts {
  adapter: BffSignInAdapter & SignInAdapter;
  parts: { transport: Transport; capabilities: Capabilities };
}

/**
 * `appViewOrigin` is where this deployment serves mini-app views from, as `/bff/session`
 * reported it, whether or not sign-in is offered; null while views are off or the BFF is missing.
 */
export type BffProbe =
  | { status: "ready"; bff: BffParts; appViewOrigin: string | null }
  | { status: "unavailable"; appViewOrigin: string | null }
  | { status: "unreachable" }
  /** `retryAfterMs` is the wait the answer asked for (`Retry-After`), when it gave one. */
  | { status: "busy"; retryAfterMs?: number };

export interface BffBootOptions extends BffAdapterOptions {
  fetch?: typeof fetch;
  nav: Navigator;
  /** How long `/bff/session` may take. */
  timeoutMs: number;
}

/**
 * Only a 404 says the BFF is missing. A throttle (429) says it is busy. Anything else (no
 * answer, timeout, a server error, or an edge refusal such as 403) says nothing about the
 * session, so it is retried rather than read as signed out.
 */
function failedProbe(error: unknown): BffProbe {
  if (!(error instanceof RpcError)) return { status: "unreachable" };
  if (error.code === "NOT_FOUND") return { status: "unavailable", appViewOrigin: null };
  if (error.code === "RATE_LIMITED")
    return error.retryAfterMs === undefined ? { status: "busy" } : { status: "busy", retryAfterMs: error.retryAfterMs };
  return { status: "unreachable" };
}

export async function probeBff(opts: BffBootOptions): Promise<BffProbe> {
  const client = new BffClient({ fetch: opts.fetch });
  let info: Awaited<ReturnType<BffClient["session"]>>;
  try {
    info = await client.session(AbortSignal.timeout(opts.timeoutMs));
  } catch (error) {
    return failedProbe(error);
  }
  if (info.signIn !== "available" || !info.issuer) return { status: "unavailable", appViewOrigin: info.appViewOrigin };
  const adapter = new BffSignInAdapter(client, info.issuer, opts.nav, { ...opts, issuerKind: info.issuerKind });
  const transport = new BffTransport(client, adapter);
  const capabilities = bffCapabilities(adapter, transport);
  adapter.asksWorkspaceControls = () => capabilities.workspaceControls();
  adapter.onChange((session) => {
    transport.sessionChanged(session.status === "signed-in");
    // Before anyone hears of the change: no previous principal's or workspace's map is shown.
    capabilities.sync();
  });
  // The page's account ended on this device: nothing more of it is read either.
  adapter.onStopped(() => {
    if (adapter.stopped()?.reason === "account-changed") transport.abortStreams();
  });
  await adapter.restore(info, AbortSignal.timeout(WORKSPACE_READ_MS)).catch(() => undefined);
  capabilities.sync();
  return {
    status: "ready",
    bff: { adapter, parts: { transport: recheckOnRefusal(transport, capabilities), capabilities } },
    appViewOrigin: info.appViewOrigin,
  };
}

/**
 * The capability map from the server's capability read, through the BFF, for the signed-in
 * account and its open workspace. Read again whenever either changes.
 */
export function bffCapabilities(
  adapter: Pick<BffSignInAdapter, "getSession">,
  transport: Pick<BffTransport, "readCapabilities">,
): ServerCapabilities {
  return createServerCapabilities({
    scope() {
      const session = adapter.getSession();
      if (session.status !== "signed-in") return null;
      return JSON.stringify([session.account.id, session.account.workspace?.id ?? null]);
    },
    read: (signal, fresh) => transport.readCapabilities(signal, fresh),
  });
}

/**
 * Loads the app the BFF serves now, for a page the BFF found out of date. A plain reload of
 * an installed app would load the same cached, outdated bundle again, so it goes through
 * the PWA host: a waiting new version is activated (`applyUpdate`), and otherwise the page
 * reloads past the cached app shell (`reloadFromNetwork`, which guards against loops).
 */
export function reloadForUpdate(pwa: Runtime["pwa"]): void {
  if (!pwa) {
    window.location.reload();
    return;
  }
  const { updateReady, reloadRequired } = pwa.getSnapshot();
  void (updateReady || reloadRequired ? pwa.applyUpdate() : pwa.reloadFromNetwork());
}

/** The browser's navigation; `reload` goes through `reloadForUpdate`. */
export function browserNavigator(pwa?: Runtime["pwa"]): Navigator {
  return {
    assign: (url) => window.location.assign(url),
    reload: () => reloadForUpdate(pwa),
    /** The in-app page sign-in returns to: where the session observer sent the user from, else home. */
    returnPath() {
      const from = (window.history.state as { usr?: { from?: unknown } } | null)?.usr?.from;
      // The Worker checks `return_to` again; this keeps an unsafe path from being sent at all.
      return typeof from === "string" ? safeReturnPath(from) : "/";
    },
  };
}
