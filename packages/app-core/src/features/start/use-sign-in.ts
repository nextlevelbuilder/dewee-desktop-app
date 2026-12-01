import { createContext, createElement, type ReactNode, useCallback, useContext, useEffect, useReducer, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { startDemo } from "./demo-registry";
import {
  initialSignInState,
  resolveServer,
  type ServerChoice,
  type ServerInfo,
  type SignedInAccount,
  type SignInError,
  SignInFailure,
  type SignInState,
  signInReducer,
} from "./sign-in-flow";

/**
 * One sign-in implementation. Desktop (loopback PKCE run by the native host) and web
 * (same-origin BFF with an HttpOnly cookie) provide their own; the demo runtime uses
 * a simulated one. Adapters keep every credential outside UI code and return only
 * display identity.
 */
export interface SignInAdapter {
  /** Check a server: reachable, compatible version, supported sign-in method. */
  discover(origin: string, kind: ServerChoice["kind"], signal: AbortSignal): Promise<ServerInfo>;
  /**
   * Start the trusted browser handoff. Call `onWaiting` once the browser step is
   * pending; resolve when the session exists. Must honour `signal` (cancel/expiry).
   */
  begin(server: ServerInfo, opts: { signal: AbortSignal; onWaiting: (expiresAt: number) => void }): Promise<SignedInAccount>;
  /** Re-open the pending browser step, when the platform supports it. */
  reopen?(): void;
  /** Accounts stored on this device (display identity only). */
  listAccounts(): Promise<readonly SignedInAccount[]>;
  switchTo(id: string, signal: AbortSignal): Promise<SignedInAccount>;
}

const SignInAdapterContext = createContext<SignInAdapter | null>(null);

/** Hosts wrap the app with their real adapter once the server supports client sign-in. */
export function SignInAdapterProvider({ adapter, children }: { adapter: SignInAdapter; children: ReactNode }) {
  return createElement(SignInAdapterContext.Provider, { value: adapter }, children);
}

export interface SignInApi extends SignInState {
  /** Stored accounts; null while loading. */
  accounts: readonly SignedInAccount[] | null;
  canReopen: boolean;
  check(choice: ServerChoice): void;
  start(choice: ServerChoice): void;
  cancel(): void;
  retry(): void;
  reopen(): void;
  reset(): void;
  switchTo(id: string): void;
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
const toError = (e: unknown): SignInError => (e instanceof SignInFailure ? e.reason : "failed");

/**
 * The whole sign-in interaction. Without a provided adapter, a demo runtime uses
 * the simulated one and every other runtime reports `unavailable`, so the screen
 * explains the state instead of faking a login.
 */
export function useSignIn(): SignInApi {
  const { demo } = useRuntime();
  const provided = useContext(SignInAdapterContext);
  const available = provided !== null || demo;
  const [state, dispatch] = useReducer(signInReducer, available, initialSignInState);
  const [accounts, setAccounts] = useState<readonly SignedInAccount[] | null>(available ? null : []);
  const stateRef = useRef(state);
  stateRef.current = state;
  const ctrl = useRef<AbortController | null>(null);
  const last = useRef<ServerChoice | null>(null);

  const adapter = useCallback(async (): Promise<SignInAdapter | null> => {
    if (provided) return provided;
    if (!demo) return null;
    return (await startDemo()).signIn;
  }, [provided, demo]);

  /** Abandon any pending attempt and start a new one. */
  const fresh = useCallback(() => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    return c;
  }, []);

  const run = useCallback(
    async (choice: ServerChoice, begin: boolean) => {
      if (!available) return;
      const target = resolveServer(choice);
      last.current = choice;
      if (!target.ok) {
        ctrl.current?.abort();
        dispatch({ type: "fail", error: target.reason === "not-https" ? "not-https" : "invalid-address" });
        return;
      }
      const c = fresh();
      try {
        const a = await adapter();
        if (!a || c.signal.aborted) return;
        let server = stateRef.current.server;
        if (!server || server.origin !== target.origin || server.kind !== choice.kind || stateRef.current.status === "error") {
          dispatch({ type: "check" });
          server = await a.discover(target.origin, choice.kind, c.signal);
          if (c.signal.aborted) return;
          dispatch({ type: "found", server });
          if (!server.compatible) return;
        }
        if (!begin) return;
        dispatch({ type: "start" });
        const account = await a.begin(server, {
          signal: c.signal,
          onWaiting: (expiresAt) => {
            if (!c.signal.aborted) dispatch({ type: "waiting", expiresAt });
          },
        });
        if (!c.signal.aborted) dispatch({ type: "done", account });
      } catch (e) {
        if (c.signal.aborted || isAbort(e)) return;
        dispatch({ type: "fail", error: toError(e) });
      }
    },
    [available, adapter, fresh],
  );

  // The handoff link expires: stop waiting and explain.
  useEffect(() => {
    if (state.status !== "waiting-browser" || state.expiresAt === null) return;
    const id = window.setTimeout(
      () => {
        ctrl.current?.abort();
        dispatch({ type: "expire" });
      },
      Math.max(0, state.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(id);
  }, [state.status, state.expiresAt]);

  useEffect(() => {
    let cancelled = false;
    adapter()
      .then((a) => a?.listAccounts() ?? [])
      .then((list) => !cancelled && setAccounts(list))
      .catch(() => !cancelled && setAccounts([]));
    return () => {
      cancelled = true;
    };
  }, [adapter]);

  // Leaving the screen abandons any pending attempt.
  useEffect(() => () => ctrl.current?.abort(), []);

  return {
    ...state,
    accounts,
    canReopen: provided?.reopen !== undefined,
    check: (choice) => void run(choice, false),
    start: (choice) => void run(choice, true),
    retry: () => {
      if (last.current) void run(last.current, true);
    },
    cancel: () => {
      ctrl.current?.abort();
      dispatch({ type: "cancel" });
    },
    reopen: () => provided?.reopen?.(),
    reset: () => {
      ctrl.current?.abort();
      if (available) dispatch({ type: "reset" });
    },
    switchTo: (id) => {
      if (!available) return;
      const c = fresh();
      dispatch({ type: "start" });
      adapter()
        .then((a) => (a ? a.switchTo(id, c.signal) : Promise.reject(new SignInFailure("failed"))))
        .then((account) => !c.signal.aborted && dispatch({ type: "done", account }))
        .catch((e: unknown) => !c.signal.aborted && !isAbort(e) && dispatch({ type: "fail", error: toError(e) }));
    },
  };
}
