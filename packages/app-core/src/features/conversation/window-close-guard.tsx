import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { ConfirmDialog } from "../start/confirm-dialog";
import { convMessages } from "./messages";
import { unsettledCount } from "./unsettled";

/**
 * Asks before the desktop window closes while unsent messages would be lost (they live in
 * memory only). A WebView does not reliably show a `beforeunload` prompt when its window
 * closes, so the host asks the app through `Runtime.onCloseRequested` and closes the
 * window only when this resolves true. Hosts without it (web) rely on `beforeunload`.
 */
export function WindowCloseGuard() {
  const { onCloseRequested } = useRuntime();
  const t = useT(convMessages);
  const [asking, setAsking] = useState<number | null>(null);
  const answer = useRef<((close: boolean) => void) | null>(null);

  const settle = useCallback((close: boolean) => {
    answer.current?.(close);
    answer.current = null;
    setAsking(null);
  }, []);
  const stay = useCallback(() => settle(false), [settle]);

  useEffect(() => {
    if (!onCloseRequested) return;
    return onCloseRequested(() => {
      const count = unsettledCount();
      if (count === 0) return Promise.resolve(true);
      // A second close request while asking answers the first with "stay".
      answer.current?.(false);
      return new Promise<boolean>((resolve) => {
        answer.current = resolve;
        setAsking(count);
      });
    });
  }, [onCloseRequested]);

  // Unmounting never leaves the host waiting.
  useEffect(() => () => answer.current?.(false), []);

  return (
    <ConfirmDialog
      open={asking !== null}
      destructive
      title={t("closeTitle")}
      body={t("closeBody", { n: asking ?? 0 })}
      cancelLabel={t("leaveStay")}
      confirmLabel={t("closeDiscard")}
      onCancel={stay}
      onConfirm={() => settle(true)}
    />
  );
}
