import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, Fragment, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { createStore, type StoreApi, useStore } from "zustand";
import { reconnectAttempts } from "../../screens/plugins/reconnect-attempts";
import { resetSessionState, useSession } from "../../shell/session";
import { type SignInSession, useSignInAdapter } from "./sign-in-adapter";
import type { SignedInAccount } from "./sign-in-flow";
import { WorkspaceWatchProvider } from "./workspace-watch";

const accountOf = (session: SignInSession): SignedInAccount | null => (session.status === "signed-in" ? session.account : null);

/** Identity of a session for change detection: the account and the workspace it is in. */
const keyOf = (account: SignedInAccount | null): string | null => (account ? `${account.id}\u0000${account.workspace?.id ?? ""}` : null);

/** Where a session ended: nothing scoped renders on that entry while sign-in replaces it. */
interface EndedMarker {
  epoch: number;
  entry: string;
}

interface SessionScope {
  /** Increases on every account or workspace change and on every session end. */
  epoch: number;
  ended: EndedMarker | null;
}

type SessionScopeStore = StoreApi<SessionScope>;

/**
 * Each app root owns its session counter and ended marker: the observer creates them and
 * provides them to the routes below, so a marker or counter never outlives its root.
 * Only these are per root. Identity, the inbox count, the dock, the query cache and the
 * shell's session state stay app-wide: shipped builds run one root per tab or window.
 */
const SessionScopeContext = createContext<SessionScopeStore | null>(null);

/**
 * Forget everything that belongs to the previous account, then show `next` (if any).
 * The shell's session-end routine (`resetSessionState`) handles the shell side: display
 * identity, inbox count, the mini-app dock and its catalog, switch banners, workspace
 * status, and stopping device control when the principal leaves. This adds mutations,
 * every cached query and, when the principal changes or signs out, the Connectors screen's
 * reconnect attempts (whose keys only their own person may send again).
 *
 * - Mutations still running for the previous account lose their callbacks, so they
 *   cannot report or write into the cache once they settle, then they are forgotten.
 * - Queries no screen uses are removed.
 * - Queries a mounted screen uses are reset rather than removed (a removed query keeps
 *   feeding its last data to the screen watching it, and a re-render would fetch a new
 *   one). With a next account they refetch as that account, whose identity is set first;
 *   with none they stay empty and do not fetch, because sign-in replaces the screen.
 */
export function resetAccountState(queryClient: QueryClient, next: SignedInAccount | null, previous?: SignedInAccount | null): void {
  const principalChanged = previous === undefined ? undefined : previous?.id !== next?.id;
  resetSessionState(next ? { user: next.user, workspace: next.workspace ?? null } : null, principalChanged);
  // Unconfirmed reconnects carry an idempotency key the previous person confirmed; no one else may send it.
  if (principalChanged !== false) reconnectAttempts(queryClient).clear();
  const mutations = queryClient.getMutationCache();
  for (const mutation of mutations.getAll()) {
    mutation.setOptions({ ...mutation.options, onMutate: undefined, onSuccess: undefined, onError: undefined, onSettled: undefined });
  }
  mutations.clear();
  void queryClient.cancelQueries();
  queryClient.removeQueries({ type: "inactive" });
  if (next) void queryClient.resetQueries({ type: "active" });
  else for (const query of queryClient.getQueryCache().findAll({ type: "active" })) query.reset();
}

type AccountSeed = (account: SignedInAccount) => void;
const accountSeeds = new Set<AccountSeed>();

/**
 * Lets a runtime fill account-scoped shell state (the demo runtime's dock and inbox
 * badge) for each account that becomes current. Seeds run after the previous
 * account's state is reset, so they only ever add the new account's state. A seed
 * that throws is reported and skipped; it never stops the adapter's other listeners.
 * Returns a function that removes the seed.
 */
export function onAccountSignedIn(seed: AccountSeed): () => void {
  accountSeeds.add(seed);
  return () => {
    accountSeeds.delete(seed);
  };
}

function runSeeds(account: SignedInAccount): void {
  for (const seed of accountSeeds) {
    try {
      seed(account);
    } catch (error) {
      console.error("Account seed failed", error);
    }
  }
}

function showIdentity(account: SignedInAccount): void {
  useSession.getState().setSession(account.user, account.workspace);
}

/**
 * Wraps a route's whole element so nothing a screen holds for one session outlives it.
 *
 * - On every account or workspace change the element remounts, dropping screen-local
 *   state such as a selected item, an open dialog, a draft or a running mutation's
 *   observer.
 * - On the history entry where the session ended it renders nothing until sign-in
 *   replaces that entry, so the old screen neither shows its data nor fetches again.
 *
 * Every route uses it except sign-in, which must stay mounted through its own sign-in
 * and switch to return the user to where they came from. It must render inside its
 * app root's `SessionObserver`, which owns the scope.
 */
export function SessionScoped({ children }: { children: ReactNode }) {
  const store = useContext(SessionScopeContext);
  if (!store) throw new Error("SessionScoped must render inside SessionObserver");
  return <ScopedBy store={store}>{children}</ScopedBy>;
}

function ScopedBy({ store, children }: { store: SessionScopeStore; children: ReactNode }) {
  const { key } = useLocation();
  const epoch = useStore(store, (scope) => scope.epoch);
  const ended = useStore(store, (scope) => scope.ended);
  if (ended && ended.epoch === epoch && ended.entry === key) return null;
  return <Fragment key={epoch}>{children}</Fragment>;
}

/**
 * The one place that follows the sign-in adapter's session. Mounted once inside the
 * router, for the whole app.
 *
 * - First observation: the session the adapter restored only fills in a missing identity.
 * - Account or workspace changed (sign-in, switch): reset, show the new identity, run
 *   the registered account seeds, and start a new scope so routes remount.
 * - Session ended (sign-out, expiry, revocation, another window): reset, start a new
 *   scope, then go to `/login` with the current page as the one to return to. Already
 *   on `/login`, it stays there and keeps the page it should return to.
 *
 * It reacts inside the adapter's change notification, so the shell stores change before
 * React renders the new session. It wraps every route of its app root (and owns that
 * root's session counter and ended marker), so a sign-out that finishes after its
 * screen closed still ends on `/login`.
 */
export function SessionObserver({ children }: { children?: ReactNode }) {
  const [scope] = useState<SessionScopeStore>(() => createStore<SessionScope>(() => ({ epoch: 0, ended: null })));
  return (
    <SessionScopeContext.Provider value={scope}>
      {/* First child: its effects run before the screens' own, as when it was their sibling. */}
      <FollowSession scope={scope} />
      <WorkspaceWatchProvider>{children}</WorkspaceWatchProvider>
    </SessionScopeContext.Provider>
  );
}

function FollowSession({ scope }: { scope: SessionScopeStore }): null {
  const { adapter } = useSignInAdapter();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const locationRef = useRef(location);
  locationRef.current = location;

  // Sign-in took over: the entry where the session ended is gone.
  useEffect(() => {
    scope.setState((s) => (s.ended && s.ended.entry !== location.key ? { ended: null } : s));
  }, [scope, location.key]);

  useEffect(() => {
    if (!adapter) return;
    let current = accountOf(adapter.getSession());
    if (current && !useSession.getState().user) showIdentity(current);
    const sync = () => {
      const next = accountOf(adapter.getSession());
      if (keyOf(next) === keyOf(current)) return;
      const previous = current;
      current = next;
      resetAccountState(queryClient, next, previous);
      if (next) runSeeds(next);
      const { pathname, search, hash, key } = locationRef.current;
      const leave = !next && pathname !== "/login";
      scope.setState((s) => {
        const epoch = s.epoch + 1;
        return { epoch, ended: leave ? { epoch, entry: key } : null };
      });
      if (leave) navigateRef.current("/login", { replace: true, state: { from: `${pathname}${search}${hash}` } });
    };
    const unsubscribe = adapter.subscribe(sync);
    // A change between the first read and subscribing is not missed.
    sync();
    return unsubscribe;
  }, [adapter, queryClient, scope]);

  return null;
}
