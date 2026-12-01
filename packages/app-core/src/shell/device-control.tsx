import { formatShortcut, Icon, matchesShortcut } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { useT } from "../runtime";
import { shellMessages } from "./messages";

/** The global stop shortcut: ⌘⇧. on macOS, Ctrl+Shift+. elsewhere. */
export const STOP_SHORTCUT = "Mod+Shift+.";

/** How long a stop confirmation stays on screen. */
export const STOP_NOTE_MS = 8_000;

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

interface Outcome {
  kind: StopOutcome;
  agent?: string;
  device?: string;
  /** Increases with every report, so the same outcome twice is announced twice. */
  seq: number;
}

interface DeviceControlState {
  session: DeviceControlSession | null;
  stopping: boolean;
  /** Last stop outcome, shown and announced once; cleared when a new session starts. */
  outcome: Outcome | null;
}

export const useDeviceControl = create<DeviceControlState>(() => ({ session: null, stopping: false, outcome: null }));

let outcomeSeq = 0;
const outcome = (o: Omit<Outcome, "seq">): Outcome => ({ ...o, seq: ++outcomeSeq });

export function controlStarted(session: DeviceControlSession): void {
  useDeviceControl.setState({ session, stopping: false, outcome: null });
}

export function controlEnded(id: string): void {
  if (useDeviceControl.getState().session?.id === id) useDeviceControl.setState({ session: null, stopping: false });
}

/**
 * Stop whatever is running. With nothing running it says so instead of pretending; while
 * a stop is already in flight it does nothing more. The broker's answer only applies to
 * the session it was asked about: if that session ended meanwhile the confirmation is
 * still shown, and if another session started it is left untouched.
 */
export async function stopDeviceControl(): Promise<StopOutcome | "busy"> {
  const { session, stopping } = useDeviceControl.getState();
  if (!session) {
    useDeviceControl.setState({ outcome: outcome({ kind: "nothing" }) });
    return "nothing";
  }
  if (stopping) return "busy";
  useDeviceControl.setState({ stopping: true });
  try {
    await session.stop();
    const now = useDeviceControl.getState().session;
    const done = outcome({ kind: "stopped", agent: session.agent, device: session.device });
    if (now === session) useDeviceControl.setState({ session: null, stopping: false, outcome: done });
    else if (now === null) useDeviceControl.setState({ outcome: done });
    return "stopped";
  } catch {
    if (useDeviceControl.getState().session === session) {
      useDeviceControl.setState({ stopping: false, outcome: outcome({ kind: "failed" }) });
    }
    return "failed";
  }
}

/** Where the shell wants the stop bar: under its top bar. Absent outside the shell. */
const useStopSlot = create<{ el: HTMLElement | null }>(() => ({ el: null }));
// Stable, so React only calls it when the slot mounts or unmounts.
const registerSlot = (el: HTMLDivElement | null) => {
  useStopSlot.setState({ el });
};

/** Lets the stop bar draw inside the shell, above dialog backdrops, while the shell is shown. */
export function StopBarSlot() {
  return <div className="stop-slot" data-isolate-keep="" ref={registerSlot} />;
}

/**
 * The device stop lane, mounted once for the whole app outside the router: the stop
 * shortcut on every screen (sign-in, start-up, version notices and workspace switches
 * included), a status bar whenever an agent controls a device, and a short visible
 * confirmation that is also announced. It is marked to stay reachable while a dialog
 * makes the rest of the page inert.
 */
export function DeviceStopLane() {
  const t = useT(shellMessages);
  const session = useDeviceControl((s) => s.session);
  const stopping = useDeviceControl((s) => s.stopping);
  const last = useDeviceControl((s) => s.outcome);
  const slot = useStopSlot((s) => s.el);
  const [note, setNote] = useState<{ text: string; seq: number } | null>(null);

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
    if (!last) return setNote(null);
    setNote({
      seq: last.seq,
      text:
        last.kind === "nothing"
          ? t("stopNothing")
          : last.kind === "stopped"
            ? t("stopDone", { agent: last.agent ?? "", device: last.device ?? "" })
            : t("stopFailed"),
    });
    const id = setTimeout(() => setNote(null), STOP_NOTE_MS);
    return () => clearTimeout(id);
  }, [last, t]);

  // When the bar goes away with focus on Stop, focus would drop to the page; inside an
  // open dialog it returns to that dialog instead.
  const hadBar = useRef(false);
  useEffect(() => {
    if (session) {
      hadBar.current = true;
      return;
    }
    if (!hadBar.current) return;
    hadBar.current = false;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')?.focus();
  }, [session]);

  // Publish where the bar ends, so dialogs open below it instead of under it.
  const barRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the bar appears or moves into or out of the shell
  useEffect(() => {
    const el = barRef.current;
    const root = document.documentElement;
    if (!el) return;
    const measure = () => root.style.setProperty("--stop-bar-bottom", `${Math.ceil(el.getBoundingClientRect().bottom)}px`);
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      root.style.removeProperty("--stop-bar-bottom");
    };
  }, [session !== null, slot]);

  const keys = formatShortcut(STOP_SHORTCUT);
  const bar = session && (
    <section ref={barRef} className="statusbar" aria-label={t("deviceControl")}>
      <span className="stop-dot" aria-hidden="true" />
      <b>{t("stopBarActive", { agent: session.agent, device: session.device })}</b>
      {session.detail && (
        <span className="s13" style={{ opacity: 0.8 }}>
          {session.detail}
        </span>
      )}
      {last?.kind === "failed" && <span className="s13">{t("stopFailed")}</span>}
      <span style={{ marginLeft: "auto" }} />
      {/* Stays focusable while stopping, so focus never drops to the page. */}
      <button
        type="button"
        className="btn-stop"
        aria-disabled={stopping || undefined}
        aria-busy={stopping || undefined}
        onClick={() => {
          if (!stopping) void stopDeviceControl();
        }}
      >
        <Icon name="stop" size={14} />
        {stopping ? t("stopping") : t("stopNow")}
        <span className="mono small" aria-hidden="true">
          {keys}
        </span>
        <span className="sr">{t("stopShortcut", { keys })}</span>
      </button>
    </section>
  );
  // A failure is already written in the bar; the note then only announces it.
  const noteInBar = last?.kind === "failed" && session !== null;
  return (
    <div data-isolate-keep="">
      <div className={noteInBar ? "sr" : "stop-note"} aria-live="assertive" aria-atomic="true">
        {/* A new node per report, so a repeated outcome is announced again. */}
        {note && <span key={note.seq}>{note.text}</span>}
      </div>
      {bar && (slot ? createPortal(bar, slot) : <div className="stop-lane-top">{bar}</div>)}
    </div>
  );
}
