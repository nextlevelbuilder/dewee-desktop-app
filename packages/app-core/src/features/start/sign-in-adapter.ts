import { createContext, createElement, type ReactNode, useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { useRuntime } from "../../runtime";
import { startDemo } from "./demo-registry";
import type { ServerChoice, ServerInfo, SignedInAccount } from "./sign-in-flow";

/** The host's view of the session. Display identity only, never a token. */
export type SignInSession = { status: "signed-out" } | { status: "signed-in"; account: SignedInAccount };

/**
 * One sign-in implementation. Desktop (loopback PKCE run by the native host) and web
 * (same-origin BFF with an HttpOnly cookie) provide their own; the demo runtime uses
 * a simulated one. Adapters keep every credential outside UI code and return only
 * display identity. Failures reject with `SignInFailure` so the UI can explain them.
 */
export interface SignInAdapter {
  /** Check a server: reachable, version and the minimum this app needs, supported sign-in method. */
  discover(origin: string, kind: ServerChoice["kind"], signal: AbortSignal): Promise<ServerInfo>;
  /**
   * Start the trusted browser handoff. Call `onWaiting` once the browser step is
   * pending. Resolve only after the session exists and `getSession()` already reports
   * it as signed in, so screens that follow the session see the user signed in.
   * Must honour `signal` (cancel and expiry) and leave nothing behind when aborted.
   */
  begin(server: ServerInfo, opts: { signal: AbortSignal; onWaiting: (expiresAt: number) => void }): Promise<SignedInAccount>;
  /** Re-open the pending browser step, when the platform supports it. */
  reopen?(): void;
  /**
   * Accounts stored on this device (display identity only). An account signed out with
   * `signOut` is no longer listed; one whose session expired or was revoked stays listed
   * until it is signed out. Other windows of the app rely on this to tell a sign-out,
   * which discards what this device keeps for the account, from an expiry, which keeps it.
   */
  listAccounts(): Promise<readonly SignedInAccount[]>;
  /** Make a stored account the active session; same completion rule as `begin`. */
  switchTo(id: string, signal: AbortSignal): Promise<SignedInAccount>;
  /**
   * Current session. Return the same object until the session changes, because it is
   * read as a `useSyncExternalStore` snapshot.
   */
  getSession(): SignInSession;
  /**
   * Call `listener` after every session change, including ones the host starts
   * (expiry, revocation, another window). Returns the unsubscribe function. The app's
   * session observer resets identity and every account-scoped cache on each change
   * of account or workspace, and opens `/login` when the session ends.
   *
   * Notify only once the app's transport already uses the new session's credentials
   * (or, after the session ended, none). The observer refetches the open screen's data
   * inside this notification, so notifying earlier would load the new account's view
   * with the previous account's credentials.
   *
   * A sign-out in another window of this app must be reported here within 60 seconds
   * (`HEARD_SIGN_OUT_MS`), with `listAccounts` no longer listing the account by then. That
   * window's message to this one is only a claim; this window discards the account's
   * unsent messages and drafts once its own adapter confirms the claim. A sign-out
   * reported later is not applied here: what this window kept stays hidden, never shown
   * to another identity, until the account signs out in this window.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Sign `accountId` out on this device: end the session with the server, delete its
   * credentials from secure storage, purge the account's cached data and close its
   * connections. Resolve only when all of that is done; the UI promises exactly this.
   */
  signOut(accountId: string, signal: AbortSignal): Promise<void>;
}

const SignInAdapterContext = createContext<SignInAdapter | null>(null);

/** Hosts wrap the app with their real adapter once the server supports client sign-in. */
export function SignInAdapterProvider({ adapter, children }: { adapter: SignInAdapter; children: ReactNode }) {
  return createElement(SignInAdapterContext.Provider, { value: adapter }, children);
}

export interface AdapterSource {
  adapter: SignInAdapter | null;
  /** True while the demo runtime is still loading its simulated adapter. */
  pending: boolean;
  /** True when the simulated demo adapter is in use (no host adapter was provided). */
  simulated: boolean;
}

/**
 * The adapter in effect: the host's, else the simulated one in a demo runtime, else
 * none (sign-in is unavailable in this build).
 */
export function useSignInAdapter(): AdapterSource {
  const { demo } = useRuntime();
  const provided = useContext(SignInAdapterContext);
  const [loaded, setLoaded] = useState<SignInAdapter | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (provided || !demo) return;
    let cancelled = false;
    startDemo().then(
      (d) => !cancelled && setLoaded(d.signIn),
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [provided, demo]);
  if (provided) return { adapter: provided, pending: false, simulated: false };
  if (!demo) return { adapter: null, pending: false, simulated: false };
  return { adapter: loaded, pending: loaded === null && !failed, simulated: true };
}

export type SessionView = { status: "loading" } | SignInSession;

const LOADING: SessionView = { status: "loading" };
const SIGNED_OUT: SessionView = { status: "signed-out" };
const noSubscription = () => () => {};

/** The session as the sign-in adapter reports it; without an adapter nobody is signed in. */
export function useSignInSession(): { session: SessionView; adapter: SignInAdapter | null; simulated: boolean } {
  const { adapter, pending, simulated } = useSignInAdapter();
  const subscribe = useCallback((listener: () => void) => (adapter ? adapter.subscribe(listener) : noSubscription()), [adapter]);
  const snapshot = useCallback((): SessionView => (adapter ? adapter.getSession() : pending ? LOADING : SIGNED_OUT), [adapter, pending]);
  const session = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { session, adapter, simulated };
}
