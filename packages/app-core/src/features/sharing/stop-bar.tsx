import { Icon } from "@dewee/ui";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../runtime";
import { sharingMessages } from "./messages";
import { ReasonButton, stopKeys } from "./parts";

/**
 * Local stop affordance for Computer Use screens. This build cannot start or observe
 * device control, so the bar says only that; it never claims what a device or agent is
 * doing, because no allowlisted status method exists yet. Pressing Stop (or the
 * shortcut) reports that this preview has no session to stop and changes nothing.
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
  const [presses, setPresses] = useState(0);
  const [announce, setAnnounce] = useState(false);
  // Clear the live region first, then refill it on the next frame, so every press is
  // announced again instead of only the first.
  const stop = useCallback(() => {
    setAnnounce(false);
    setPresses((n) => n + 1);
  }, []);
  useEffect(() => {
    if (presses === 0) return;
    const id = requestAnimationFrame(() => setAnnounce(true));
    return () => cancelAnimationFrame(id);
  }, [presses]);
  useStopShortcut(stop);
  const keys = stopKeys();
  return (
    <section className="cu-statusbar" aria-label={t("controlLabel")}>
      <span className="cu-dot" aria-hidden="true" />
      <span className="col" style={{ gap: 0, flex: "1 1 220px", minWidth: 0 }}>
        <b>{t("offInBuild")}</b>
        <span className="s13">{t("stopBarDetail")}</span>
        <span className="s13" role="status">
          {announce ? t("stopNothing") : ""}
        </span>
      </span>
      <span className="row">
        <ReasonButton small off reasonId={reasonId} title={t("takeOverReason")}>
          {t("takeOver")}
        </ReasonButton>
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
