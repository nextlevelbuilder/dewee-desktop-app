import { ariaKeyShortcut, formatShortcut, Icon, spokenShortcut } from "@dewee/ui";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../runtime";
import { STOP_SHORTCUT } from "../../shell/device-control";
import { sharingMessages } from "./messages";
import { ReasonButton } from "./parts";

/**
 * Local stop affordance for Computer Use screens. This build cannot start or observe
 * device control, so the bar says only that; it never claims what a device or agent is
 * doing, because no allowlisted status method exists yet. Pressing Stop reports that this
 * preview has no session to stop and changes nothing. The shortcut it shows belongs to
 * the app-wide device stop lane (`DeviceStopLane`), which answers it on every screen and
 * announces the result, so the bar does not handle it a second time.
 */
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
  const keys = formatShortcut(STOP_SHORTCUT);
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
        <button type="button" className="cu-stop row" style={{ gap: 6 }} onClick={stop} aria-keyshortcuts={ariaKeyShortcut(STOP_SHORTCUT)}>
          <Icon name="stop" size={14} />
          {t("stopNow")}
          <span className="mono small" aria-hidden="true">
            {keys}
          </span>
          <span className="sr">{t("stopShortcut", { keys: spokenShortcut(STOP_SHORTCUT) })}</span>
        </button>
      </span>
    </section>
  );
}
