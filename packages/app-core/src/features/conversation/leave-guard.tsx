import { useCallback, useEffect, useRef } from "react";
import { type Blocker, type BlockerFunction, useBlocker } from "react-router";
import { useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { ConfirmDialog } from "../start/confirm-dialog";
import { convMessages } from "./messages";

/**
 * Asks before leaving a conversation whose unsettled messages this device cannot keep
 * (no verified identity key, see `unsettled.ts`). Leaving means a different page or
 * conversation; opening a mini-app beside it (`?app=`) is not leaving. "Discard and
 * leave" is the only path that drops them; once a verified key keeps them, `count` is 0
 * and nothing is asked. Reloading or closing the window is covered by `beforeunload`.
 */
export function LeaveGuard({ count, onDiscard }: { count: number; onDiscard: () => void }) {
  const t = useT(convMessages);
  const shouldBlock = useCallback<BlockerFunction>(
    // A session that just ended is never held up: the shell clears its identity before it
    // sends the user to sign in, and nothing could be kept for a session that is gone.
    ({ currentLocation, nextLocation }) =>
      count > 0 && currentLocation.pathname !== nextLocation.pathname && useSession.getState().user !== null,
    [count],
  );
  const blocker = useBlocker(shouldBlock);
  const ref = useRef(blocker);
  ref.current = blocker;
  const stay = useCallback(() => ref.current.reset?.(), []);
  // Each blocked navigation proceeds once. "Discard and leave" proceeds and empties the count
  // together, and the router's new state can reach this component a render after the count
  // does; proceeding the same blocked navigation again would throw inside the router.
  const proceeded = useRef<Blocker | null>(null);
  const leave = useCallback(() => {
    const current = ref.current;
    if (current.state !== "blocked" || proceeded.current === current) return;
    proceeded.current = current;
    current.proceed();
  }, []);

  // The messages settled while the prompt was open: nothing is lost by leaving now.
  useEffect(() => {
    if (blocker.state === "blocked" && count === 0) leave();
  }, [blocker, count, leave]);

  return (
    <ConfirmDialog
      open={blocker.state === "blocked" && count > 0}
      destructive
      title={t("leaveTitle")}
      body={t("leaveBody", { n: count })}
      cancelLabel={t("leaveStay")}
      confirmLabel={t("leaveDiscard")}
      onCancel={stay}
      onConfirm={() => {
        onDiscard();
        leave();
      }}
    />
  );
}
