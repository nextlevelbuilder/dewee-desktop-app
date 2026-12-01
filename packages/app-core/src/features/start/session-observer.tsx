import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { type SignInSession, useSignInAdapter } from "./sign-in-adapter";
import type { SignedInAccount } from "./sign-in-flow";

const accountOf = (session: SignInSession): SignedInAccount | null => (session.status === "signed-in" ? session.account : null);

/** Identity of a session for change detection: the account and the workspace it is in. */
const keyOf = (account: SignedInAccount | null): string | null => (account ? `${account.id}\u0000${account.workspace?.id ?? ""}` : null);

/**
 * Forget everything that belongs to the previous account, then show `next` (if any):
 * display identity, inbox count, the workspace's mini-app dock, pending mutations and
 * every cached query.
 *
 * Queries no screen uses are removed. Queries a mounted screen uses are reset rather
 * than removed: a removed query keeps feeding its last data to the screen still
 * watching it, while a reset tells that screen at once (it shows its loading state)
 * and refetches as the new account, whose identity is set first.
 */
export function resetAccountState(queryClient: QueryClient, next: SignedInAccount | null): void {
  useSession.getState().setSession(next?.user ?? null, next?.workspace ?? null);
  useSession.getState().setInboxCount(0);
  useDock.setState({ apps: [], activeId: null });
  void queryClient.cancelQueries();
  queryClient.getMutationCache().clear();
  queryClient.removeQueries({ type: "inactive" });
  void queryClient.resetQueries({ type: "active" });
}

type AccountSeed = (account: SignedInAccount) => void;
const accountSeeds = new Set<AccountSeed>();

/**
 * Lets a runtime fill account-scoped shell state (the demo runtime's dock and inbox
 * badge) for each account that becomes current. Seeds run after the previous
 * account's state is reset, so they only ever add the new account's state. Returns
 * a function that removes the seed.
 */
export function onAccountSignedIn(seed: AccountSeed): () => void {
  accountSeeds.add(seed);
  return () => {
    accountSeeds.delete(seed);
  };
}

function showIdentity(account: SignedInAccount): void {
  useSession.getState().setSession(account.user, account.workspace);
}

/**
 * The one place that follows the sign-in adapter's session. Mounted once inside the
 * router, for the whole app.
 *
 * - First observation: the session the adapter restored only fills in a missing identity.
 * - Account or workspace changed (sign-in, switch): reset, show the new identity, then
 *   run the registered account seeds for it.
 * - Session ended (sign-out, expiry, revocation, another window): reset, then go to `/login`.
 *
 * It reacts inside the adapter's change notification, before React renders the new
 * session, so no screen paints the previous account's data under the new one. It
 * lives above every screen, so a sign-out that finishes after its screen closed
 * still ends on `/login`.
 */
export function SessionObserver(): null {
  const { adapter } = useSignInAdapter();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    if (!adapter) return;
    let current = accountOf(adapter.getSession());
    if (current && !useSession.getState().user) showIdentity(current);
    const sync = () => {
      const next = accountOf(adapter.getSession());
      if (keyOf(next) === keyOf(current)) return;
      current = next;
      resetAccountState(queryClient, next);
      if (next) for (const seed of accountSeeds) seed(next);
      // Already on sign-in: stay, keeping the page it should return to.
      if (!next && pathnameRef.current !== "/login") navigateRef.current("/login", { replace: true });
    };
    const unsubscribe = adapter.subscribe(sync);
    // A change between the first read and subscribing is not missed.
    sync();
    return unsubscribe;
  }, [adapter, queryClient]);

  return null;
}
