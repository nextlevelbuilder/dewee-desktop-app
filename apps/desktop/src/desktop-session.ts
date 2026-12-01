import {
  type ServerInfo,
  type SignedInAccount,
  type SignInAdapter,
  type SignInError,
  SignInFailure,
  type SignInSession,
} from "@dewee/app-core";
import {
  type Capabilities,
  type ConnectionState,
  createCapabilities,
  Emitter,
  type ErrorShape,
  RpcError,
  type Transport,
} from "@dewee/core";

/**
 * What this module needs from the native host. `main.tsx` passes the Tauri functions;
 * tests pass a fake host. Every command is typed on the Rust side and none returns a token.
 */
export interface HostBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Follow a host event; resolves with the function that stops following it. */
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
  /** A channel the host sends values on while a command runs. */
  channel<T>(onMessage: (value: T) => void): unknown;
}

/** The event the host sends on every session change, including expiry and revocation. */
export const SESSION_EVENT = "dewee://session";

interface Snapshot {
  generation: number;
  session: SignInSession;
}

/** One event of a chat turn, forwarded unchanged from the server. */
export interface StreamFrame {
  event: string;
  data: unknown;
}

/**
 * The client API relay, run by the native host with the session's credentials. Answers
 * are the server's JSON; failures reject with `RpcError` in the client's error codes.
 */
export interface ClientRelay {
  workspaces(): Promise<unknown>;
  agents(workspaceId: string): Promise<unknown>;
  sessions(request: { workspaceId: string; agentKey?: string; limit?: number; offset?: number }): Promise<unknown>;
  history(request: { workspaceId: string; sessionKey: string; cursor?: string; limit?: number }): Promise<unknown>;
  abort(request: { workspaceId: string; sessionKey: string; runId?: string; agentKey?: string }): Promise<unknown>;
  /** Send a chat turn; resolves when the turn's stream ends. Never resent on failure. */
  stream(
    request: { workspaceId: string; message: string; agentKey?: string; sessionKey?: string },
    onFrame: (frame: StreamFrame) => void,
  ): Promise<void>;
}

export interface DesktopSession {
  adapter: SignInAdapter;
  transport: Transport;
  capabilities: Capabilities;
  relay: ClientRelay;
}

const SIGNED_OUT: SignInSession = { status: "signed-out" };

const REASONS: ReadonlySet<string> = new Set<SignInError>(["unreachable", "not-offered", "expired", "denied", "secure-store", "failed"]);

const abortError = () => new DOMException("Aborted", "AbortError");

/** The host's sign-in failure as the start screens explain it. */
function toSignInError(error: unknown): Error {
  const reason = typeof error === "object" && error !== null ? (error as { reason?: unknown }).reason : undefined;
  if (reason === "cancelled") return abortError();
  return new SignInFailure(typeof reason === "string" && REASONS.has(reason) ? (reason as SignInError) : "failed");
}

/** The host's relay failure as an `RpcError`, so `classifyError` reads it like any other. */
function toRpcError(error: unknown): RpcError {
  if (typeof error === "object" && error !== null && "code" in error) return new RpcError(error as ErrorShape);
  return new RpcError({ code: "", message: typeof error === "string" ? error : "The app could not reach its native host." });
}

function isSnapshot(value: unknown): value is Snapshot {
  if (typeof value !== "object" || value === null) return false;
  const { generation, session } = value as { generation?: unknown; session?: { status?: unknown; account?: unknown } };
  if (typeof generation !== "number" || typeof session !== "object" || session === null) return false;
  if (session.status === "signed-out") return true;
  return session.status === "signed-in" && typeof session.account === "object" && session.account !== null;
}

/** Wait for `promise`, but stop waiting when `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Desktop sign-in and relay over the native host. Loads the current session before it
 * resolves, so `getSession()` is right from the first render.
 */
export async function createDesktopSession(bridge: HostBridge): Promise<DesktopSession> {
  const listeners = new Set<() => void>();
  const states = new Emitter<ConnectionState>();
  let current: Snapshot = { generation: -1, session: SIGNED_OUT };
  const stateOf = (session: SignInSession): ConnectionState => (session.status === "signed-in" ? "connected" : "signed-out");

  /** Take a host snapshot unless a newer one was already seen. */
  const apply = (next: unknown) => {
    if (!isSnapshot(next) || next.generation <= current.generation) return;
    const changed = JSON.stringify(next.session) !== JSON.stringify(current.session);
    // Same content keeps the same object: it is a useSyncExternalStore snapshot.
    current = { generation: next.generation, session: changed ? next.session : current.session };
    if (!changed) return;
    // The transport reports the new state before anyone hears of the change.
    states.emit(stateOf(current.session));
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // One failing listener must not keep the others from hearing of the change.
        console.error("A session listener failed", error);
      }
    }
  };
  const sync = async () => apply(await bridge.invoke<unknown>("auth_session"));

  const stopListening = await bridge.listen<unknown>(SESSION_EVENT, apply);
  await sync();

  const adapter: SignInAdapter = {
    async discover(origin, kind, signal) {
      try {
        const server = await untilAborted(bridge.invoke<ServerInfo>("auth_discover", { origin, kind }), signal);
        return { ...server, kind };
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      }
    },
    async begin(server, { signal, onWaiting }) {
      if (signal.aborted) throw abortError();
      const cancel = () => void bridge.invoke("auth_cancel").catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const account = await bridge.invoke<SignedInAccount>("auth_begin", {
          origin: server.origin,
          kind: server.kind,
          onWaiting: bridge.channel<number>((expiresAt) => onWaiting(expiresAt)),
        });
        if (signal.aborted) {
          // The browser step finished as it was cancelled: honour the cancel.
          await bridge.invoke("auth_sign_out", { accountId: account.id }).catch(() => undefined);
          await sync();
          throw abortError();
        }
        await sync();
        return account;
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    reopen() {
      void bridge.invoke("auth_reopen").catch(() => undefined);
    },
    async listAccounts() {
      try {
        return await bridge.invoke<SignedInAccount[]>("auth_accounts");
      } catch (error) {
        throw toSignInError(error);
      }
    },
    // Switching is one short server check; once sent it is not withdrawn, so an abort
    // only stops waiting for it.
    async switchTo(id, signal) {
      try {
        const account = await untilAborted(bridge.invoke<SignedInAccount>("auth_switch", { accountId: id }), signal);
        await sync();
        return account;
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      }
    },
    getSession: () => current.session,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Sign-out is never left half done: once started it runs to the end.
    async signOut(accountId, signal) {
      if (signal.aborted) throw abortError();
      try {
        await bridge.invoke("auth_sign_out", { accountId });
      } catch (error) {
        throw toSignInError(error);
      } finally {
        await sync().catch(() => undefined);
      }
    },
  };

  const transport: Transport = {
    kind: "desktop",
    async request<T>(method: string): Promise<T> {
      if (current.session.status !== "signed-in") throw new RpcError({ code: "UNAUTHENTICATED", message: `Sign in to use ${method}` });
      // The desktop app reaches the server through the typed client relay, not Gateway RPC.
      throw new RpcError({ code: "NOT_IMPLEMENTED", message: `${method} is not available in this app yet` });
    },
    subscribe: () => () => {},
    onState: (listener) => states.on(listener),
    state: () => stateOf(current.session),
    dispose() {
      stopListening();
      states.clear();
      listeners.clear();
    },
  };

  const relay = <T>(command: string, args?: Record<string, unknown>) =>
    bridge.invoke<T>(command, args).catch((error: unknown) => {
      throw toRpcError(error);
    });

  return {
    adapter,
    transport,
    // Every feature stays gated until the client API and its capabilities are verified end to end.
    capabilities: createCapabilities({}, "gated"),
    relay: {
      workspaces: () => relay("client_workspaces"),
      agents: (workspaceId) => relay("client_agents", { workspaceId }),
      sessions: (request) => relay("client_sessions", { request }),
      history: (request) => relay("client_history", { request }),
      abort: (request) => relay("client_abort", { request }),
      stream: (request, onFrame) => relay<void>("client_stream", { request, onEvent: bridge.channel<StreamFrame>(onFrame) }),
    },
  };
}
