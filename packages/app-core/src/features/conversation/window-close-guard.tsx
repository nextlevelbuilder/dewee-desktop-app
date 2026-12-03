import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { ConfirmDialog } from "../start/confirm-dialog";
import { convMessages } from "./messages";
import { type UnsentCounts, unsentCounts, unsentTotal, useDescribeUnsent, useUnsentCounts } from "./unsent";

/**
 * Asks before the desktop window closes while unsent messages, drafts or attached files would be lost
 * (they live in memory only). A WebView does not reliably show a `beforeunload` prompt
 * when its window closes, so the host asks the app through `Runtime.onCloseRequested` and
 * closes the window only when this resolves true. Hosts without it (web) rely on the
 * `beforeunload` guard in `unsent.ts`, which uses the same count.
 *
 * The same count is reported to the host as it changes (`Runtime.reportUnsent`): when the
 * OS ends the app (logging out, shutting down, the macOS Dock's Quit), the host must answer
 * at once, so it asks first only while this last report says something would be lost.
 */
export function WindowCloseGuard() {
  const { onCloseRequested, reportUnsent } = useRuntime();
  const t = useT(convMessages);
  const describe = useDescribeUnsent();
  const closeBody = (counts: UnsentCounts) => {
    const { what, one } = describe(counts);
    return t(one ? "closeBodyOne" : "closeBodyOther", { what });
  };
  const unsent = useUnsentCounts();
  const reason = unsentTotal(unsent) > 0 ? t("endSessionReason", { what: describe(unsent).what }) : null;
  useEffect(() => {
    reportUnsent?.(reason);
  }, [reportUnsent, reason]);
  // Once the guard is gone nothing here can ask, so the host must not wait for it.
  useEffect(() => () => reportUnsent?.(null), [reportUnsent]);

  const [asking, setAsking] = useState<UnsentCounts | null>(null);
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
      const counts = unsentCounts();
      if (unsentTotal(counts) === 0) return Promise.resolve(true);
      // A second close request while asking answers the first with "stay".
      answer.current?.(false);
      return new Promise<boolean>((resolve) => {
        answer.current = resolve;
        setAsking(counts);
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
      body={asking ? closeBody(asking) : ""}
      cancelLabel={t("leaveStay")}
      confirmLabel={t("closeDiscard")}
      onCancel={stay}
      onConfirm={() => settle(true)}
    />
  );
}
