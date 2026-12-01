import { Button, Icon } from "@dewee/ui";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../runtime";
import { sharingMessages } from "./messages";
import { stopKeys } from "./parts";

/**
 * Local stop affordance for Computer Use screens. This build never starts control, so
 * the bar states that nothing is running and the stop action reports exactly that.
 * The real stop lane lives in the native broker, not in this UI.
 */
export function useStopShortcut(onStop: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "Period") {
        e.preventDefault();
        onStop();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onStop]);
}

export function StopBar({ reasonId }: { reasonId: string }) {
  const t = useT(sharingMessages);
  const [stopped, setStopped] = useState(false);
  const stop = useCallback(() => setStopped(true), []);
  useStopShortcut(stop);
  const keys = stopKeys();
  return (
    <section className="cu-statusbar" aria-label={t("stopNow")}>
      <span className="cu-dot" aria-hidden="true" />
      <span className="col" style={{ gap: 0, flex: "1 1 220px", minWidth: 0 }}>
        <b>{t("stopBarIdle")}</b>
        <span className="s13" role="status">
          {stopped ? t("stopNothing") : t("stopBarIdleDetail")}
        </span>
      </span>
      <span className="row">
        <Button small disabled title={t("takeOverReason")} aria-describedby={reasonId}>
          {t("takeOver")}
        </Button>
        <button
          type="button"
          className="cu-stop row"
          style={{ gap: 6 }}
          onClick={stop}
          aria-keyshortcuts={keys === "⌘⇧." ? "Meta+Shift+." : "Control+Shift+."}
        >
          <Icon name="stop" size={14} />
          {t("stopNow")}
          <span className="mono small" aria-hidden="true">
            {keys}
          </span>
          <span className="sr">{t("stopShortcut", { keys })}</span>
        </button>
      </span>
    </section>
  );
}
