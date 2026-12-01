import { useSession } from "../../shell/session";
import { useSignInSession } from "../start/sign-in-adapter";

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

/**
 * Runs `onEnd` when the session ends (sign-out, expiry, revocation). The shell clears its
 * identity only then; an account or workspace switch sets the next identity directly, so
 * switching never triggers it.
 */
export function onSessionEnd(onEnd: () => void): () => void {
  return useSession.subscribe((s, prev) => {
    if (prev.user && !s.user) onEnd();
  });
}
