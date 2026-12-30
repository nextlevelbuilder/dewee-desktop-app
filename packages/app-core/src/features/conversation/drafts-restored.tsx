import { type ReactNode, useEffect, useState } from "react";
import { useSignInSession } from "../start/sign-in-adapter";
import { draftsRestored, restoreDrafts } from "./draft-persistence";

/** How long screens wait for the device's draft store before showing without it. */
export const DRAFT_RESTORE_WAIT_MS = 3_000;

/**
 * Holds `children` back until the signed-in account's saved drafts are in memory, so no composer
 * opens empty and then writes over its own saved draft. A store that fails or hangs never keeps
 * the app closed: after `DRAFT_RESTORE_WAIT_MS` the screens show without the saved drafts.
 */
export function DraftsRestored({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const { session } = useSignInSession();
  const account = session.status === "signed-in" ? session.account : null;
  const tag = account ? JSON.stringify([account.server, account.where, account.id]) : null;
  /** The account that was waited for; an answer or a timeout both let the screens show. */
  const [done, setDone] = useState<string | null>(null);
  const waiting = account !== null && done !== tag && !draftsRestored(account);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per account, not per new session object
  useEffect(() => {
    if (!account) return;
    let current = true;
    const show = () => {
      if (current) setDone(tag);
    };
    const timer = setTimeout(show, DRAFT_RESTORE_WAIT_MS);
    restoreDrafts(account).then(show, (error: unknown) => {
      console.warn("Saved drafts could not be read on this device", error);
      show();
    });
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [tag]);

  return waiting ? fallback : children;
}
