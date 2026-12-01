import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { type SignInSession, useSignInAdapter } from "./sign-in-adapter";
import type { SignedInAccount } from "./sign-in-flow";

const accountOf = (session: SignInSession): SignedInAccount | null => (session.status === "signed-in" ? session.account : null);

/** Identity of a session for change detection: the account and the workspace it is in. */
const keyOf = (account: SignedInAccount | null): string | null => (account ? `${account.id}\u0000${account.workspace?.id ?? ""}` : null);

/**
 * Forget everything that belongs to the previous account: display identity, inbox
 * count, the workspace's mini-app dock and every cached query. Runs before the next
 * account's identity is set, so nothing from the previous account can render.
 */
export function resetAccountState(queryClient: QueryClient): void {
  useSession.getState().setSession(null, null);
  useSession.getState().setInboxCount(0);
  useDock.setState({ apps: [], activeId: null });
  queryClient.clear();
}

function showIdentity(account: SignedInAccount): void {
  useSession.getState().setSession(account.user, account.workspace);
}

/**
 * The one place that follows the sign-in adapter's session. Mounted once inside the
 * router, for the whole app.
 *
 * - First observation: the session the adapter restored only fills in a missing identity.
 * - Account or workspace changed (sign-in, switch): reset, then show the new identity.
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
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    if (!adapter) return;
    let current = accountOf(adapter.getSession());
    if (current && !useSession.getState().user) showIdentity(current);
    const sync = () => {
      const next = accountOf(adapter.getSession());
      if (keyOf(next) === keyOf(current)) return;
      current = next;
      resetAccountState(queryClient);
      if (next) showIdentity(next);
      else navigateRef.current("/login", { replace: true });
    };
    const unsubscribe = adapter.subscribe(sync);
    // A change between the first read and subscribing is not missed.
    sync();
    return unsubscribe;
  }, [adapter, queryClient]);

  return null;
}
