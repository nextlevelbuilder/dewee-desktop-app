import { formatShortcut, Icon, matchesShortcut } from "@dewee/ui";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { useT } from "../runtime";
import { shellMessages } from "./messages";

/** The global stop shortcut: ⌘⇧. on macOS, Ctrl+Shift+. elsewhere. */
export const STOP_SHORTCUT = "Mod+Shift+.";

/**
 * An agent controlling a device. Reported by the trusted device broker integration,
 * never by screens or extensions; `stop` asks the broker to end control and must be
 * safe to call more than once.
 */
export interface DeviceControlSession {
  id: string;
  agent: string;
  device: string;
  /** Short context such as the window in use and the time left. */
  detail?: string;
  stop(): Promise<void>;
}

export type StopOutcome = "stopped" | "nothing" | "failed";

interface DeviceControlState {
  session: DeviceControlSession | null;
  stopping: boolean;
  /** Last stop outcome, announced once; cleared when a new session starts. */
  outcome: { kind: StopOutcome; agent?: string; device?: string } | null;
}

export const useDeviceControl = create<DeviceControlState>(() => ({ session: null, stopping: false, outcome: null }));

export function controlStarted(session: DeviceControlSession): void {
  useDeviceControl.setState({ session, stopping: false, outcome: null });
}

export function controlEnded(id: string): void {
  if (useDeviceControl.getState().session?.id === id) useDeviceControl.setState({ session: null, stopping: false });
}

/** Stop whatever is running. With nothing running it says so instead of pretending. */
export async function stopDeviceControl(): Promise<StopOutcome> {
  const { session } = useDeviceControl.getState();
  if (!session) {
    useDeviceControl.setState({ outcome: { kind: "nothing" } });
    return "nothing";
  }
  useDeviceControl.setState({ stopping: true });
  try {
    await session.stop();
    useDeviceControl.setState({
      session: null,
      stopping: false,
      outcome: { kind: "stopped", agent: session.agent, device: session.device },
    });
    return "stopped";
  } catch {
    useDeviceControl.setState({ stopping: false, outcome: { kind: "failed" } });
    return "failed";
  }
}

/**
 * Shell-level stop lane: a status bar under the top bar whenever an agent controls a
 * device, and the stop shortcut on every screen. When nothing runs there is no bar,
 * and the shortcut announces that nothing was running.
 */
export function DeviceStopBar() {
  const t = useT(shellMessages);
  const session = useDeviceControl((s) => s.session);
  const stopping = useDeviceControl((s) => s.stopping);
  const outcome = useDeviceControl((s) => s.outcome);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !matchesShortcut(e, STOP_SHORTCUT)) return;
      e.preventDefault();
      void stopDeviceControl();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!outcome) return setAnnouncement("");
    setAnnouncement(
      outcome.kind === "nothing"
        ? t("stopNothing")
        : outcome.kind === "stopped"
          ? t("stopDone", { agent: outcome.agent ?? "", device: outcome.device ?? "" })
          : t("stopFailed"),
    );
  }, [outcome, t]);

  const keys = formatShortcut(STOP_SHORTCUT);
  return (
    <>
      <div className="sr" aria-live="assertive" aria-atomic="true">
        {announcement}
      </div>
      {session && (
        <section className="statusbar" aria-label={t("deviceControl")}>
          <span className="stop-dot" aria-hidden="true" />
          <b>{t("stopBarActive", { agent: session.agent, device: session.device })}</b>
          {session.detail && (
            <span className="s13" style={{ opacity: 0.8 }}>
              {session.detail}
            </span>
          )}
          {outcome?.kind === "failed" && <span className="s13">{t("stopFailed")}</span>}
          <span style={{ marginLeft: "auto" }} />
          <button type="button" className="btn-stop" onClick={() => void stopDeviceControl()} disabled={stopping}>
            <Icon name="stop" size={14} />
            {stopping ? t("stopping") : t("stopNow")}
            <span className="mono small" aria-hidden="true">
              {keys}
            </span>
            <span className="sr">{t("stopShortcut", { keys })}</span>
          </button>
        </section>
      )}
    </>
  );
}
