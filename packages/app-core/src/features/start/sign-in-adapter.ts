import { consoleOriginOf, type WorkspaceListing } from "@dewee/core";
import { createContext, createElement, type ReactNode, useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { useRuntime } from "../../runtime";
import { startDemo } from "./demo-registry";
import type { ServerChoice, ServerInfo, SignedInAccount, SignInHint } from "./sign-in-flow";

/**
 * Something the person should know about how the last session ended.
 * - `local-copy-pending`: signed out, but the device's secure store refused to delete
 *   the saved sign-in. The app never restores it and deletes it the next time it can
 *   use the store, at the latest at the next start.
 * - `local-copy-kept`: signed out, but the app could neither delete the saved sign-in
 *   nor record that it must; the device may still hold it after a restart.
 * - `record-unreadable`: the app's record of signed-out accounts is damaged, so it
 *   treated every account on the device as signed out to be safe.
 * - `record-unavailable`: the app could not open that record just now, so it signed no
 *   account back in; nothing was signed out.
 * - `ended-for-safety`: the server ended the sign-in to protect the account (a refresh
 *   answer was lost and the retry looked like a reused token).
 */
export type SignedOutNotice = "local-copy-pending" | "local-copy-kept" | "record-unreadable" | "record-unavailable" | "ended-for-safety";

/** What a sign-out left on the device when the secure store refused to delete it. */
export type LocalCopyNotice = Extract<SignedOutNotice, "local-copy-pending" | "local-copy-kept">;

/** Which OS secure store keeps a native app's sign-in, so messages can name it. */
export type SecureStoreKind = "keychain" | "credential-manager" | "secret-service";

/**
 * The one server a host that signs in only to its own server (`servers: "own"`) signs in to,
 * as that host's server reports it. `kind` says who runs it: Dewee Cloud, or a self-hosted
 * server. Display only; the host's server stays the authority on where sign-in goes.
 */
export interface OwnServer {
  origin: string;
  host: string;
  kind: ServerChoice["kind"];
}

/** The host's view of the session. Display identity only, never a token. */
export type SignInSession = { status: "signed-out"; notice?: SignedOutNotice } | { status: "signed-in"; account: SignedInAccount };

/**
 * The active account's workspace list, for telling a person why no workspace is open and for
 * noticing when one becomes ready.
 */
export interface WorkspaceListSource {
  /**
   * The list as last read for this account, or null before a first read and after a sign-out or an
   * account change. The same object until it changes (a `useSyncExternalStore` snapshot).
   */
  get(): WorkspaceListing | null;
  /** Called after `get` changes. */
  subscribe(listener: () => void): () => void;
  /**
   * Reads the list now, past any cache. When no workspace is open and the answer has one that can
   * be, it is opened: the session changes like on any workspace change. A workspace already in use
   * is never replaced. Rejects when the list could not be read.
   */
  recheck(signal: AbortSignal): Promise<void>;
}

/**
 * One sign-in implementation. Desktop (loopback PKCE run by the native host) and web
 * (same-origin BFF with an HttpOnly cookie) provide their own; the demo runtime uses
 * a simulated one. Adapters keep every credential outside UI code and return only
 * display identity. Failures reject with `SignInFailure` so the UI can explain them.
 */
export interface SignInAdapter {
  /** Where this adapter keeps sign-ins on the device, when it uses an OS secure store. */
  readonly secureStore?: SecureStoreKind;
  /** The name of this app's entries in that store, so a message can tell which to delete. */
  readonly secureStoreEntry?: string;
  /**
   * Which servers this adapter can sign in to. `any` (also when unset): Dewee Cloud or any
   * self-hosted address the person enters. `own`: only the one server this host is set up
   * for (the web app's BFF signs in to its own issuer), so the sign-in screen offers no other
   * server and says where a self-hosted server is signed in to instead. `discover` still
   * refuses any other server; this only keeps the screen from offering one.
   */
  readonly servers?: "any" | "own";
  /**
   * With `servers: "own"`, the server that is, so the sign-in screen names it instead of the
   * Dewee Cloud this build was made for. Unset: the screen describes this build's Dewee Cloud.
   */
  readonly ownServer?: OwnServer;
  /** Check a server: reachable, version and the minimum this app needs, supported sign-in method. */
  discover(origin: string, kind: ServerChoice["kind"], signal: AbortSignal): Promise<ServerInfo>;
  /**
   * Start the trusted browser handoff. Call `onWaiting` once the browser step is
   * pending, and `onHint` (when given) with what the person should know while it is,
   * or `null` once that no longer applies. Resolve only after the session exists and `getSession()` already reports
   * it as signed in, so screens that follow the session see the user signed in.
   * Must honour `signal` (cancel and expiry) and leave nothing behind when aborted.
   */
  begin(
    server: ServerInfo,
    opts: { signal: AbortSignal; onWaiting: (expiresAt: number) => void; onHint?: (hint: SignInHint | null) => void },
  ): Promise<SignedInAccount>;
  /** Re-open the pending browser step, when the platform supports it. */
  reopen?(): void;
  /**
   * Accounts stored on this device (display identity only). An account signed out with
   * `signOut` is no longer listed. A host whose windows hold sessions of their own keeps an
   * account whose session expired or was revoked listed until it is signed out: other
   * windows rely on this to tell a sign-out, which discards what this device keeps for the
   * account, from an expiry, which keeps it.
   *
   * Per host:
   * - Web: all tabs share one first-party session cookie, so the adapter lists only the
   *   active account. A session that ends after this tab heard another tab's sign-out
   *   claim for the same account (within `HEARD_SIGN_OUT_MS`) counts as that sign-out: the
   *   cookie this tab used is the one the sign-out cleared. A claim that arrives after the
   *   session already ended counts the same way, at once and with no time bound: the adapter
   *   lists no account by then, and the claim is an explicit sign-out of that account. A
   *   session that ends with no claim heard, before or after, is an expiry and keeps unsent
   *   work.
   * - Desktop: a single window, so no claim from another window exists. The native host
   *   removes an account once its sign-in has ended for good.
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
   * One exception: when the device's secure store refuses the deletion, the account is
   * still signed out and this resolves with the `local-copy-pending` notice (or, when even
   * that could not be recorded, `local-copy-kept`); for the active account the signed-out
   * session carries it too. Resolving says nothing about which account is left: for an
   * account that was not active, only `listAccounts` no longer listing it proves it gone.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: an adapter with nothing to report resolves with no value, as every existing one does
  signOut(accountId: string, signal: AbortSignal): Promise<LocalCopyNotice | void>;
  /** Unset for a host that lists no workspaces: the app then never names or rechecks one. */
  readonly workspaceList?: WorkspaceListSource;
}

const SignInAdapterContext = createContext<SignInAdapter | null>(null);

/** Hosts wrap the app with their real adapter once the server supports client sign-in. */
export function SignInAdapterProvider({ adapter, children }: { adapter: SignInAdapter; children: ReactNode }) {
  return createElement(SignInAdapterContext.Provider, { value: adapter }, children);
}

/** True when the host provided a real sign-in adapter, so this build can sign in. */
export function useHostSignIn(): boolean {
  return useContext(SignInAdapterContext) !== null;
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

/** `raw` when it is exactly an http(s) origin as the URL standard writes it, else null. */
export function exactServerOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === raw ? raw : null;
  } catch {
    return null;
  }
}

/**
 * The exact origin of the server the active account signed in to, as the host's sign-in adapter
 * reports it, or null: signed out, no host adapter (a demo's simulated one included, which this
 * never loads), or an origin that is not exact. It follows account switches, so a link is never
 * judged against a previous account's server.
 */
export function useServerOrigin(): string | null {
  return useAccountValue((account) => exactServerOrigin(account.origin));
}

/**
 * The origin of the console of the server the active account signed in to: the one that server
 * last named to the host, else the sign-in origin itself. Null whenever `useServerOrigin` is.
 */
export function useConsoleOrigin(): string | null {
  return useAccountValue((account) => {
    const server = exactServerOrigin(account.origin);
    return server && (consoleOriginOf({ console_origin: account.consoleOrigin }) ?? server);
  });
}

/**
 * The console origin the active account's server named itself, for links that only a console can
 * serve. Unlike `useConsoleOrigin` there is no fallback to the sign-in origin: null when the
 * server named none.
 */
export function useNamedConsoleOrigin(): string | null {
  return useAccountValue((account) => consoleOriginOf({ console_origin: account.consoleOrigin }));
}

/** `read` of the active account, following account switches; null while signed out or with no host adapter. */
function useAccountValue(read: (account: SignedInAccount) => string | null): string | null {
  const adapter = useContext(SignInAdapterContext);
  const subscribe = useCallback((listener: () => void) => (adapter ? adapter.subscribe(listener) : noSubscription()), [adapter]);
  const snapshot = () => {
    const session = adapter?.getSession();
    return session?.status === "signed-in" ? read(session.account) : null;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
