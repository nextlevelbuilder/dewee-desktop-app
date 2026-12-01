import { useSession } from "../../shell/session";
import { useSignInSession } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";

/**
 * Key for something this device keeps for the app session (in memory only) on behalf of
 * one verified identity: server, signed-in account, user and workspace from the sign-in
 * adapter, plus `part` (a conversation, say). Null when there is no verified identity,
 * so nothing is ever kept under unverified data.
 *
 * Every identity part comes from the adapter's signed-in account, and only while the shell
 * session agrees with it, so a key never pairs two identities during a switch.
 */
export function useVerifiedKey(part: string | null): string | null {
  const { session } = useSignInSession();
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  if (!part || session.status !== "signed-in" || !user) return null;
  const a = session.account;
  if (a.user.id !== user.id || (a.workspace?.id ?? null) !== (workspace?.id ?? null)) return null;
  return JSON.stringify([a.server, a.where, a.id, a.user.id, a.workspace?.id ?? null, part]);
}

/** True when `key` (from `useVerifiedKey`) belongs to `account`, in any of its workspaces. */
export function keyBelongsTo(key: string, account: SignedInAccount): boolean {
  const parts: unknown = JSON.parse(key);
  return Array.isArray(parts) && parts[0] === account.server && parts[1] === account.where && parts[2] === account.id;
}

type SignOutListener = (account: SignedInAccount) => void;
const signOutListeners = new Set<SignOutListener>();

/**
 * Runs `listener` after the user signed an account out on purpose (the sign-out flow
 * calls `announceSignOut`). A session that ends otherwise (expiry, revocation) does not
 * trigger it: what is kept stays hidden until the same verified identity signs in again,
 * so signing back in restores context.
 */
export function onSignOut(listener: SignOutListener): () => void {
  signOutListeners.add(listener);
  return () => {
    signOutListeners.delete(listener);
  };
}

/** Called by the sign-out flow once the adapter has signed `account` out. */
export function announceSignOut(account: SignedInAccount): void {
  for (const listener of signOutListeners) {
    try {
      listener(account);
    } catch (error) {
      // One listener failing never keeps another account's data from being discarded.
      console.error("Sign-out cleanup failed", error);
    }
  }
}
