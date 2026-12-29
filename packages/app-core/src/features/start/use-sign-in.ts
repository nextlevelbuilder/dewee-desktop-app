import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { startDemo } from "./demo-registry";
import { type OwnServer, type SignInAdapter, useSignInAdapter } from "./sign-in-adapter";
import {
  DEWEE_CLOUD_ORIGIN,
  initialSignInState,
  resolveServer,
  type ServerChoice,
  type SignedInAccount,
  type SignInError,
  SignInFailure,
  type SignInState,
  signInReducer,
} from "./sign-in-flow";

export interface SignInApi extends SignInState {
  /** Stored accounts; null while the first list (or a retry after a failure) loads. */
  accounts: readonly SignedInAccount[] | null;
  /** Listing the stored accounts failed; `reloadAccounts` tries again. */
  accountsFailed: boolean;
  /**
   * Lists the stored accounts again. A list already shown stays until the new one arrives,
   * so its rows, an open dialog and focus inside them survive the reload.
   */
  reloadAccounts(): void;
  canReopen: boolean;
  /** This host signs in only to its own server (the web app's BFF), so no other server is offered. */
  ownServerOnly: boolean;
  /** With `ownServerOnly`, the server it is when the host names it; otherwise null. */
  ownServer: OwnServer | null;
  /** The simulated demo adapter is in use, so outcomes and accounts are sample data. */
  simulated: boolean;
  check(choice: ServerChoice): void;
  start(choice: ServerChoice): void;
  cancel(): void;
  /** Repeat the last attempt (server sign-in or account switch); otherwise start over. */
  retry(): void;
  reopen(): void;
  reset(): void;
  switchTo(id: string): void;
}

type Attempt = { kind: "start"; choice: ServerChoice } | { kind: "switch"; id: string };

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
const toError = (e: unknown): SignInError => (e instanceof SignInFailure ? e.reason : "failed");

/** The server `account` is on, as far as the host named it. */
function switchedServer(account: SignedInAccount | undefined): SignInState["failedAccount"] {
  if (!account) return null;
  const origin = account.origin ?? null;
  if (origin) return { origin, host: new URL(origin).host };
  return { origin: null, host: account.server === "cloud" ? new URL(DEWEE_CLOUD_ORIGIN).host : account.where };
}

/**
 * The whole sign-in interaction. Without a provided adapter, a demo runtime uses
 * the simulated one and every other runtime reports `unavailable`, so the screen
 * explains the state instead of faking a login.
 */
export function useSignIn(): SignInApi {
  const { demo } = useRuntime();
  const source = useSignInAdapter();
  const provided = source.simulated ? null : source.adapter;
  const available = provided !== null || demo;
  const [state, dispatch] = useReducer(signInReducer, available, initialSignInState);
  const [accounts, setAccounts] = useState<readonly SignedInAccount[] | null>(available ? null : []);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [accountsLoad, setAccountsLoad] = useState(0);
  const listFailed = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const ctrl = useRef<AbortController | null>(null);
  const last = useRef<Attempt | null>(null);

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
      last.current = { kind: "start", choice };
      if (!target.ok) {
        ctrl.current?.abort();
        dispatch({ type: "fail", error: target.reason === "not-https" ? "not-https" : "invalid-address" });
        return;
      }
      const c = fresh();
      try {
        const a = await adapter();
        if (!a) throw new SignInFailure("failed");
        if (c.signal.aborted) return;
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
          onHint: (hint) => {
            if (!c.signal.aborted) dispatch({ type: "hint", hint });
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

  const switchTo = useCallback(
    (id: string) => {
      if (!available) return;
      last.current = { kind: "switch", id };
      // A failure is about this account's server, whatever the form holds.
      const account = switchedServer(accountsRef.current?.find((a) => a.id === id));
      const c = fresh();
      dispatch({ type: "start" });
      adapter()
        .then((a) => (a ? a.switchTo(id, c.signal) : Promise.reject(new SignInFailure("failed"))))
        .then((account) => !c.signal.aborted && dispatch({ type: "done", account }))
        .catch((e: unknown) => !c.signal.aborted && !isAbort(e) && dispatch({ type: "fail", error: toError(e), account }));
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

  // A failed load is shown as a failure with retry, never as "no accounts".
  useEffect(() => {
    if (!available) return;
    void accountsLoad; // a retry bumps this to load again
    let cancelled = false;
    // Only a failure is cleared for the placeholder; a shown list stays until the new one.
    if (listFailed.current) setAccounts(null);
    listFailed.current = false;
    setAccountsFailed(false);
    adapter()
      .then((a) => a?.listAccounts() ?? [])
      .then((list) => !cancelled && setAccounts(list))
      .catch(() => {
        if (cancelled) return;
        listFailed.current = true;
        setAccounts([]);
        setAccountsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [adapter, available, accountsLoad]);

  // Leaving the screen abandons any pending attempt.
  useEffect(() => () => ctrl.current?.abort(), []);

  const reset = () => {
    ctrl.current?.abort();
    if (available) dispatch({ type: "reset" });
  };

  return {
    ...state,
    accounts,
    accountsFailed,
    reloadAccounts: () => setAccountsLoad((n) => n + 1),
    canReopen: provided?.reopen !== undefined,
    ownServerOnly: provided?.servers === "own",
    ownServer: provided?.servers === "own" ? (provided.ownServer ?? null) : null,
    simulated: provided === null && demo,
    check: (choice) => void run(choice, false),
    start: (choice) => void run(choice, true),
    retry: () => {
      const attempt = last.current;
      if (attempt?.kind === "start") void run(attempt.choice, true);
      else if (attempt?.kind === "switch") switchTo(attempt.id);
      else reset();
    },
    cancel: () => {
      ctrl.current?.abort();
      dispatch({ type: "cancel" });
    },
    reopen: () => provided?.reopen?.(),
    reset,
    switchTo,
  };
}
