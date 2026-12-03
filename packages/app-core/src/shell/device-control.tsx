import { ariaKeyShortcut, formatShortcut, Icon, matchesShortcut, spokenShortcut } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { useT } from "../runtime";
import { LOAD_TIMEOUT_MS } from "./app-status";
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

/**
 * How long a stop waits for the broker before reporting that it could not be confirmed.
 * The same bound as every other wait in the shell; Stop works again right after.
 */
export const STOP_TIMEOUT_MS = LOAD_TIMEOUT_MS;

/** `unconfirmed`: the broker failed or did not answer in time, so control may still be running. */
export type StopOutcome = "stopped" | "nothing" | "unconfirmed";

interface Outcome {
  kind: StopOutcome;
  agent?: string;
  device?: string;
  /** Stopped for a session that has ended: the note names no agent or device. */
  redacted?: boolean;
  /** Increases with every report, so the same outcome twice is announced twice. */
  seq: number;
}

interface DeviceControlState {
  session: DeviceControlSession | null;
  stopping: boolean;
  /**
   * The person who started this control has signed out or switched account. Its agent,
   * device and detail are no longer shown; only a generic bar with Stop remains until
   * the stop is confirmed.
   */
  redacted: boolean;
  /** Last stop outcome, shown and announced once; cleared when a new session starts. */
  outcome: Outcome | null;
}

export const useDeviceControl = create<DeviceControlState>(() => ({ session: null, stopping: false, redacted: false, outcome: null }));

let outcomeSeq = 0;
const outcome = (o: Omit<Outcome, "seq">): Outcome => ({ ...o, seq: ++outcomeSeq });

/** The last session whose stop was reported, so a late confirmation is not announced twice. */
let reported: DeviceControlSession | null = null;

export function controlStarted(session: DeviceControlSession): void {
  useDeviceControl.setState({ session, stopping: false, redacted: false, outcome: null });
}

export function controlEnded(id: string): void {
  if (useDeviceControl.getState().session?.id === id) useDeviceControl.setState({ session: null, stopping: false, redacted: false });
}

/** Apply a confirmed stop of `session`: only to that session, and reported once. */
function confirmStopped(session: DeviceControlSession): void {
  const { session: now, redacted } = useDeviceControl.getState();
  if (now !== session && now !== null) return;
  const done = reported === session ? undefined : outcome({ kind: "stopped", agent: session.agent, device: session.device, redacted });
  reported = session;
  if (now === session) useDeviceControl.setState({ session: null, stopping: false, redacted: false, ...(done ? { outcome: done } : {}) });
  else if (done) useDeviceControl.setState({ outcome: done });
}

/**
 * Stop whatever is running. With nothing running it says so instead of pretending; while
 * a stop is already in flight it does nothing more. The broker's answer only applies to
 * the session it was asked about: if that session ended meanwhile the confirmation is
 * still shown, and if another session started it is left untouched.
 *
 * The wait is bounded: if the broker fails or does not answer within `timeoutMs`, the stop
 * is reported as unconfirmed and the next press sends it again (stop is safe to repeat).
 * A confirmation that arrives later still ends that session.
 */
export async function stopDeviceControl(timeoutMs: number = STOP_TIMEOUT_MS): Promise<StopOutcome | "busy"> {
  const { session, stopping } = useDeviceControl.getState();
  if (!session) {
    useDeviceControl.setState({ outcome: outcome({ kind: "nothing" }) });
    return "nothing";
  }
  if (stopping) return "busy";
  useDeviceControl.setState({ stopping: true });
  // The executor calls the broker right away; a synchronous throw counts as a failure.
  const call = new Promise<void>((done) => done(session.stop()));
  const answer = await new Promise<"ok" | "error" | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    call
      .then(
        () => resolve("ok"),
        () => resolve("error"),
      )
      .finally(() => clearTimeout(timer));
  });
  if (answer === "ok") {
    confirmStopped(session);
    return "stopped";
  }
  if (useDeviceControl.getState().session === session) {
    useDeviceControl.setState({ stopping: false, outcome: outcome({ kind: "unconfirmed" }) });
  }
  if (answer === "timeout") {
    call.then(
      () => confirmStopped(session),
      () => {},
    );
  }
  return "unconfirmed";
}

/**
 * Part of the session-end routine: the person who allowed this control has signed out or
 * switched account, so it is stopped. Its agent and device stay hidden from whoever is
 * at the screen next; if the stop cannot be confirmed, a generic bar keeps a working Stop.
 * A confirmation still on screen is cleared too, since it names that session's agent and
 * device. With nothing running it stays quiet.
 */
export function stopForSessionEnd(): void {
  const { session, outcome: shown } = useDeviceControl.getState();
  if (shown) useDeviceControl.setState({ outcome: null });
  if (!session) return;
  useDeviceControl.setState({ redacted: true });
  void stopDeviceControl();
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
  const redacted = useDeviceControl((s) => s.redacted);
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
            ? last.redacted
              ? t("stopDonePrevious")
              : t("stopDone", { agent: last.agent ?? "", device: last.device ?? "" })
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
      <b>{redacted ? t("stopBarPrevious") : t("stopBarActive", { agent: session.agent, device: session.device })}</b>
      {!redacted && session.detail && (
        <span className="s13" style={{ opacity: 0.8 }}>
          {session.detail}
        </span>
      )}
      {last?.kind === "unconfirmed" && <span className="s13">{t("stopFailed")}</span>}
      <span style={{ marginLeft: "auto" }} />
      {/* Stays focusable while stopping, so focus never drops to the page. */}
      <button
        type="button"
        className="btn-stop"
        aria-keyshortcuts={ariaKeyShortcut(STOP_SHORTCUT)}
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
        <span className="sr">{t("stopShortcut", { keys: spokenShortcut(STOP_SHORTCUT) })}</span>
      </button>
    </section>
  );
  // A failure is already written in the bar; the note then only announces it.
  const noteInBar = last?.kind === "unconfirmed" && session !== null;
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
