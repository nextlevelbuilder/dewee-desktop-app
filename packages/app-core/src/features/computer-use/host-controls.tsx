import { type Catalog, formatTime, type Vars } from "@dewee/core";
import { ariaKeyShortcut, Button, Chip, formatShortcut, Icon, spokenShortcut } from "@dewee/ui";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { ToggleRow } from "../../screens/settings/appearance-section";
import { STOP_SHORTCUT } from "../../shell/device-control";
import { useLaneStopShortcut } from "./controls";
import { type ComputerUseHost, type ComputerUsePlatform, type ComputerUseView, useComputerUseView } from "./host";
import { computerUseMessages } from "./messages";
import { PermissionSteps } from "./permission-steps";
// The bar shares the sharing feature's status bar look, whichever screen loaded first.
import "../sharing/sharing.css";
import "./computer-use.css";

/**
 * Computer Use in the desktop app: the device opt-in in Settings, and the stop bar shown on
 * every screen while the broker runs. Both only show what the host reports; the consent
 * prompt is the host's own native dialog, never these.
 */

type Key = typeof computerUseMessages extends Catalog<infer K> ? K : never;
type T = (key: Key, vars?: Vars) => string;

/**
 * The broker's global stop hotkey, which works from any app (Dewee's own shortcut works only
 * while Dewee is in front). Windows runs no broker, so it shares Linux's words.
 */
export const GLOBAL_STOP_KEYS: Record<ComputerUsePlatform, { keys: string; spoken: string }> = {
  macos: { keys: "⌃⌥⌘.", spoken: "Control+Option+Command+Period" },
  linux: { keys: "Ctrl+Alt+Super+.", spoken: "Ctrl+Alt+Super+Period" },
  other: { keys: "Ctrl+Alt+Super+.", spoken: "Ctrl+Alt+Super+Period" },
};

function unavailableLine(view: ComputerUseView, t: T): string {
  const reason = view.unavailable ?? "failed";
  if (reason === "provider-unavailable") {
    return t(view.platform === "linux" ? "unavailable.provider-unavailable.linux" : "unavailable.provider-unavailable.macos");
  }
  return t(`unavailable.${reason}`);
}

function statusLine(view: ComputerUseView, t: T): string {
  if (view.status === "unavailable") return unavailableLine(view, t);
  if (!view.optIn) return t("statusOff");
  if (view.serverSwitch === "off") return t("serverOff");
  if (view.serverSwitch === "unconfirmed") return t("serverUnconfirmed");
  if (view.serverSwitch === "unknown") return t("serverUnknown");
  if (view.status === "starting") return t("statusStarting");
  if (view.status === "running") {
    if (view.notConnected) return t(`notConnected.${view.notConnected}`);
    return t("statusRunning");
  }
  return t("statusOff");
}

/**
 * Whether the person can change the opt-in: not where Computer Use can never run. A missing
 * broker is not one of them, since reinstalling the app brings it back.
 */
const FIXED: ReadonlySet<string> = new Set(["not-in-this-build", "unsupported-platform", "macos-too-old"]);

/** Settings: the person's opt-in on this device, and where Computer Use stands. Desktop only. */
export function ComputerUseSection() {
  const { platform, computerUse } = useRuntime();
  if (platform !== "desktop" || !computerUse) return null;
  return <ComputerUseSectionBody host={computerUse} />;
}

function ComputerUseSectionBody({ host }: { host: ComputerUseHost }) {
  const t = useT(computerUseMessages);
  const view = useComputerUseView(host);
  const [failed, setFailed] = useState(false);
  const fixed = view.status === "unavailable" && FIXED.has(view.unavailable ?? "");
  const change = (on: boolean) => {
    setFailed(false);
    host.setOptIn(on).catch(() => setFailed(true));
  };
  const retryable = view.status === "unavailable" && !fixed;
  return (
    <section className="card pad col" style={{ gap: 12 }} aria-labelledby="settings-computer-use">
      <b id="settings-computer-use">{t("section")}</b>
      <ToggleRow label={t("optIn")} hint={t("optInHint")} checked={view.optIn && !fixed} off={fixed} onChange={change} />
      {!fixed && <PermissionSteps host={host} view={view} />}
      <div className="row wrap s13" style={{ gap: 8 }}>
        <span className="grow" role="status">
          {statusLine(view, t)}
        </span>
        {retryable && (
          <Button small onClick={() => host.retry()}>
            {t("tryAgain")}
          </Button>
        )}
      </div>
      {failed && (
        <div className="small" role="alert">
          {t("optInFailed")}
        </div>
      )}
    </section>
  );
}

const STATE_KEY = { running: "stateRunning", paused: "statePaused", stopped: "stateStopped" } as const;
const STATE_TONE = { running: "ok", paused: "warn", stopped: "neutral" } as const;

/**
 * The stop bar: shown on every screen while the person has opted in and the broker runs,
 * with Stop and its shortcut. Stop is a local call to the host, which tells the broker's stop
 * lane; it never waits on the network. Resume shows once stopped or paused.
 *
 * A stopped device keeps its stop across launches, so stopped shows as one compact line with
 * Resume (nothing can run, so it needs no full bar); the person can open the details. Running
 * and paused always show the full bar, so Stop is never hidden while something can run.
 */
export function ComputerUseBar({ host }: { host: ComputerUseHost }) {
  const view = useComputerUseView(host);
  // The host only runs after the opt-in; checked here too so the bar can never show without it.
  if (view.status !== "running" || !view.optIn) return null;
  return <ComputerUseBarBody host={host} view={view} />;
}

function ComputerUseBarBody({ host, view }: { host: ComputerUseHost; view: ComputerUseView }) {
  const stop = useCallback(() => host.stop(), [host]);
  useLaneStopShortcut(stop);
  // Opened details close again whenever the device leaves the stopped state.
  const [open, setOpen] = useState(false);
  const [wasStopped, setWasStopped] = useState(view.stopped);
  if (wasStopped !== view.stopped) {
    setWasStopped(view.stopped);
    setOpen(false);
  }
  if (view.stopped && !open && !view.grantFailed) return <StoppedLine host={host} onOpen={() => setOpen(true)} />;
  return <FullBar host={host} view={view} stop={stop} onHide={view.stopped ? () => setOpen(false) : undefined} />;
}

/** The stopped device, in one line: Resume stays one click away. */
function StoppedLine({ host, onOpen }: { host: ComputerUseHost; onOpen: () => void }) {
  const t = useT(computerUseMessages);
  const bar = useRef<HTMLElement>(null);
  useReservedSpace(bar);
  return (
    <section ref={bar} className="cu-statusbar cu-host-bar cu-host-bar-compact" aria-label={t("barLabel")}>
      <span className="row grow" style={{ gap: 6, minWidth: 0 }}>
        <Chip tone={STATE_TONE.stopped}>{t(STATE_KEY.stopped)}</Chip>
        <span className="small" role="status">
          {t("barLabel")}
        </span>
      </span>
      <span className="row">
        <Button small onClick={() => host.resume()}>
          {t("resume")}
        </Button>
        <Button small onClick={onOpen} aria-expanded={false}>
          {t("barDetails")}
        </Button>
      </span>
    </section>
  );
}

function FullBar({ host, view, stop, onHide }: { host: ComputerUseHost; view: ComputerUseView; stop: () => void; onHide?: () => void }) {
  const t = useT(computerUseMessages);
  const locale = useLocale();
  const bar = useRef<HTMLElement>(null);
  useReservedSpace(bar);
  const global = GLOBAL_STOP_KEYS[view.platform];
  const state = view.stopped ? "stopped" : view.paused ? "paused" : "running";
  const grant = view.activeGrant;
  const detail = view.stopped
    ? t("barStopped")
    : view.paused
      ? t("barPaused")
      : view.notConnected
        ? t(`notConnected.${view.notConnected}`)
        : grant
          ? t(grant.mode.access === "control" ? "barGrantControl" : "barGrantObserve", {
              time: formatTime(new Date(grant.expiresAtMs), locale),
            })
          : view.relay === "connecting"
            ? t("relayConnecting")
            : view.relay === "offline"
              ? t("relayOffline")
              : t("barReady");
  return (
    <section ref={bar} className="cu-statusbar cu-host-bar" aria-label={t("barLabel")}>
      <span className="col" style={{ gap: 2, flex: "1 1 220px", minWidth: 0 }}>
        <span className="row" style={{ gap: 6 }}>
          <Chip tone={STATE_TONE[state]}>{t(STATE_KEY[state])}</Chip>
          <span className="small">{t("barLabel")}</span>
        </span>
        <span className="s13" role="status">
          {detail}
        </span>
        <span className="small">
          <span aria-hidden="true">{t("stopAnywhere", { keys: global.keys })}</span>
          <span className="sr">{t("stopAnywhere", { keys: global.spoken })}</span>
        </span>
      </span>
      <span className="row">
        {(view.stopped || view.paused) && (
          <Button small onClick={() => host.resume()}>
            {t("resume")}
          </Button>
        )}
        {!view.stopped && (
          <button
            type="button"
            className="cu-stop row"
            style={{ gap: 6 }}
            onClick={stop}
            aria-keyshortcuts={ariaKeyShortcut(STOP_SHORTCUT)}
          >
            <Icon name="stop" size={14} />
            {t("stop")}
            <span className="mono small" aria-hidden="true">
              {formatShortcut(STOP_SHORTCUT)}
            </span>
            <span className="sr">{t("stopInApp", { keys: spokenShortcut(STOP_SHORTCUT) })}</span>
          </button>
        )}
        {onHide && (
          <Button small onClick={onHide} aria-expanded={true}>
            {t("barHide")}
          </Button>
        )}
      </span>
      {/* Below Stop, so Stop keeps its place. */}
      {view.grantFailed && (
        <span className="row s13" style={{ gap: 8, flex: "1 1 100%" }}>
          <span className="grow" role="alert">
            {t(`grantFailed.${view.grantFailed}`)}
          </span>
          <Button small onClick={() => host.dismissGrantFailed()}>
            {t("dismiss")}
          </Button>
        </span>
      )}
    </section>
  );
}

/**
 * While the bar shows, the app's shell is shortened by the bar's height, so the bar never
 * covers the composer or any other control at the bottom of a screen.
 */
function useReservedSpace(bar: { current: HTMLElement | null }) {
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const root = document.documentElement;
    const measure = () => root.style.setProperty("--cu-bar-space", `${el.offsetHeight}px`);
    measure();
    root.setAttribute("data-cu-bar", "");
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.removeAttribute("data-cu-bar");
      root.style.removeProperty("--cu-bar-space");
    };
  }, [bar]);
}
