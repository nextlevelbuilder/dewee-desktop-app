import { type Catalog, formatDateTime, type Locale, type Vars } from "@dewee/core";
import { ariaKeyShortcut, Button, Chip, formatShortcut, Icon, spokenShortcut } from "@dewee/ui";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { ToggleRow } from "../../screens/settings/appearance-section";
import { STOP_SHORTCUT } from "../../shell/device-control";
import { AGENT_SLOT, AgentLine } from "./agent-name";
import { useLaneStopShortcut } from "./controls";
import {
  type ComputerUseGrant,
  type ComputerUseHost,
  type ComputerUseLiveGrant,
  type ComputerUsePlatform,
  type ComputerUseView,
  type ComputerUseVirtualScreen,
  useComputerUseView,
} from "./host";
import { KeepAwakeBarButton, KeepAwakeBarLine, KeepAwakeSetting } from "./keep-awake";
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
 * while Dewee is in front). A system the app has no name for shares Linux's words.
 */
export const GLOBAL_STOP_KEYS: Record<ComputerUsePlatform, { keys: string; spoken: string }> = {
  macos: { keys: "⌃⌥⌘.", spoken: "Control+Option+Command+Period" },
  linux: { keys: "Ctrl+Alt+Super+.", spoken: "Ctrl+Alt+Super+Period" },
  windows: { keys: "Ctrl+Alt+Shift+.", spoken: "Ctrl+Alt+Shift+Period" },
  other: { keys: "Ctrl+Alt+Super+.", spoken: "Ctrl+Alt+Super+Period" },
};

const PROVIDER_UNAVAILABLE: Record<ComputerUsePlatform, Key> = {
  macos: "unavailable.provider-unavailable.macos",
  linux: "unavailable.provider-unavailable.linux",
  windows: "unavailable.provider-unavailable.windows",
  other: "unavailable.provider-unavailable.macos",
};

function unavailableLine(view: ComputerUseView, t: T): string {
  const reason = view.unavailable ?? "failed";
  if (reason === "provider-unavailable") {
    return t(PROVIDER_UNAVAILABLE[view.platform]);
  }
  return t(`unavailable.${reason}`);
}

function pausedLine(view: ComputerUseView, t: T): string {
  if (view.pausedBy === "person") return t("barPausedPerson");
  return t(view.pausedBy === "takeover" ? "barPausedTakeover" : "barPaused");
}

function statusLine(view: ComputerUseView, t: T): string {
  if (view.status === "unavailable") return unavailableLine(view, t);
  if (!view.optIn) return t("statusOff");
  if (view.serverSwitch === "off") return t("serverOff");
  if (view.serverSwitch === "unconfirmed") return t("serverUnconfirmed");
  if (view.serverSwitch === "unknown") return t("serverUnknown");
  if (view.status === "starting") return t("statusStarting");
  if (view.status === "running") {
    if (view.certificateRefused) return t("certificateRefused");
    if (view.notConnected) return t(`notConnected.${view.notConnected}`);
    return t("statusRunning");
  }
  return t("statusOff");
}

function virtualStatusLine(screen: ComputerUseVirtualScreen, t: T): string {
  if (screen.status === "unavailable") {
    return t(screen.unavailable === "virtual-display-missing" ? "unavailable.virtual-display-missing" : "virtualFailed");
  }
  if (screen.status === "off") return t("virtualWaiting");
  if (screen.status === "starting") return t("statusStarting");
  if (screen.notConnected) return t(`notConnected.${screen.notConnected}`);
  if (screen.stopped) return t("barStopped");
  return t("virtualRunning");
}

/**
 * Settings: the virtual screen's own opt-in, off unless the person turns it on, and where it
 * stands. It can only be on while Computer Use itself is.
 */
function VirtualScreenSetting({ host, view }: { host: ComputerUseHost; view: ComputerUseView }) {
  const t = useT(computerUseMessages);
  const [failed, setFailed] = useState(false);
  const screen = view.virtualScreen;
  if (!screen || !host.setVirtualScreen) return null;
  const change = (on: boolean) => {
    setFailed(false);
    host.setVirtualScreen?.(on).catch(() => setFailed(true));
  };
  const on = screen.optIn && view.optIn;
  return (
    <>
      <ToggleRow label={t("virtualOptIn")} hint={t("virtualHint")} checked={on} off={!view.optIn} onChange={change} />
      {on && (
        <div className="row wrap s13" style={{ gap: 8 }}>
          <span className="grow" role="status">
            {virtualStatusLine(screen, t)}
          </span>
          {screen.status === "unavailable" && (
            <Button small onClick={() => host.retry()}>
              {t("tryAgain")}
            </Button>
          )}
        </div>
      )}
      {failed && (
        <div className="small" role="alert">
          {t("optInFailed")}
        </div>
      )}
    </>
  );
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
      {view.removedHere && !view.optIn && (
        <div className="s13" role="status">
          {t("removedHere")}
        </div>
      )}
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
      <KeepAwakeSetting host={host} view={view} />
      {!fixed && <VirtualScreenSetting host={host} view={view} />}
    </section>
  );
}

/**
 * What the agent holding the strongest access can do, and until when, then how many
 * permissions are live when it is not the only one. Only this agent is named, and only with
 * its own access. Its name is untrusted: it stands in quotes and in its own direction
 * isolate, so neither its words nor its letters change what the line says.
 */
function grantLine(grant: ComputerUseGrant, locale: Locale, t: T, wholeScope: Key = "barScopeComputer"): ReactNode {
  const control = grant.mode.access === "control";
  const key = grant.resource.startsWith("folder:")
    ? control
      ? "barGrantFolderControl"
      : "barGrantFolderObserve"
    : grant.actions.length > 0 && grant.actions.every((a) => a.startsWith("clipboard."))
      ? "barGrantClipboard"
      : control
        ? "barGrantControl"
        : "barGrantObserve";
  const line = t(key, {
    agent: AGENT_SLOT,
    scope: t(grant.resource.startsWith("app:") ? "barScopeApp" : wholeScope),
    time: formatDateTime(new Date(grant.expiresAtMs), locale),
  });
  const more = grant.liveAgents > 1 ? "barMoreAgents" : "barMoreGrants";
  return (
    <>
      <AgentLine line={line} name={grant.agentName} />
      {grant.liveGrants > 1 && ` ${t(more, { count: grant.liveGrants, agents: grant.liveAgents })}`}
    </>
  );
}

const STATE_KEY = { running: "stateRunning", paused: "statePaused", stopped: "stateStopped" } as const;
const STATE_TONE = { running: "ok", paused: "warn", stopped: "neutral" } as const;

/**
 * The stop bar: shown on every screen while the person has opted in and the broker runs,
 * with Stop and its shortcut. Stop is a local call to the host, which tells the broker's stop
 * lane; it never waits on the network. Pause holds the agent and keeps its access; Resume
 * takes its place once stopped or paused.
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
  const t = useT(computerUseMessages);
  const locale = useLocale();
  const stop = useCallback(() => host.stop(), [host]);
  useLaneStopShortcut(stop);
  const bar = useRef<HTMLElement>(null);
  useReservedSpace(bar);
  const detailsId = useId();
  // Opened details close again whenever the device leaves the stopped state.
  const [open, setOpen] = useState(false);
  const [wasStopped, setWasStopped] = useState(view.stopped);
  if (wasStopped !== view.stopped) {
    setWasStopped(view.stopped);
    setOpen(false);
  }
  const screen = view.virtualScreen?.status === "running" ? view.virtualScreen : undefined;
  const access = useEndAccess(host, view.grants, screen?.grants, bar);
  // One window tells of both, so a notice the computer's own line already says is not repeated.
  const screenIndicator =
    screen && !screen.stopped && !(screen.indicator === view.indicator && !view.stopped) ? screen.indicator : undefined;
  const grantFailed = view.grantFailed ?? screen?.grantFailed;
  // Only a stopped device collapses: nothing can run, and Resume stays in the line.
  const collapsible = view.stopped && !(screen && !screen.stopped) && !grantFailed;
  const compact = collapsible && !open;
  const global = GLOBAL_STOP_KEYS[view.platform];
  const state = view.stopped ? "stopped" : view.paused ? "paused" : "running";
  const grant = view.activeGrant;
  const detail = view.stopped
    ? t("barStopped")
    : view.paused
      ? pausedLine(view, t)
      : view.certificateRefused
        ? t("certificateRefused")
        : view.notConnected
          ? t(`notConnected.${view.notConnected}`)
          : grant
            ? grantLine(grant, locale, t)
            : view.relay === "connecting"
              ? t("relayConnecting")
              : view.relay === "offline"
                ? t("relayOffline")
                : t("barReady");
  return (
    <section
      ref={bar}
      tabIndex={-1}
      className={`cu-statusbar cu-host-bar${compact ? " cu-host-bar-compact" : ""}`}
      aria-label={t("barLabel")}
    >
      <span className="col" style={{ gap: 2, flex: "1 1 220px", minWidth: 0 }}>
        {/* One status region in every layout, holding the state, so each change is announced. */}
        <span className="col" style={{ gap: 2 }} role="status">
          <span className="row" style={{ gap: 6 }}>
            <Chip tone={STATE_TONE[state]}>{t(STATE_KEY[state])}</Chip>
            <span className="small">{t("barLabel")}</span>
          </span>
          <span className={compact ? "sr" : "s13"} style={{ overflowWrap: "anywhere" }}>
            {detail}
          </span>
          {view.indicator && !view.stopped && <span className="s13">{t(`indicator.${view.indicator}`)}</span>}
          {screen && !compact && <VirtualScreenLine screen={screen} />}
          {screenIndicator && (
            <span className="s13">
              {t("barVirtual")} {t(`indicator.${screenIndicator}`)}
            </span>
          )}
          <KeepAwakeBarLine host={host} view={view} />
        </span>
        <span id={detailsId} className="small" hidden={compact}>
          <span aria-hidden="true">{t("stopAnywhere", { keys: global.keys })}</span>
          <span className="sr">{t("stopAnywhere", { keys: global.spoken })}</span>
        </span>
      </span>
      <span className="row">
        {/* The two differ only when a restart came between a stop and its resume. */}
        {screen && (screen.stopped || screen.paused) && !view.stopped && !view.paused && (
          <Button small onClick={() => host.resume()}>
            {t("resumeVirtual")}
          </Button>
        )}
        {/* Before Pause and Stop, so both keep their place. */}
        {access.button}
        {/* One button whose label changes, so it keeps focus. */}
        <Button small onClick={() => (view.stopped || view.paused ? host.resume() : host.pause())}>
          {t(view.stopped || view.paused ? "resume" : "pause")}
        </Button>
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
        {/* One button that stays put and keeps focus; only the details below it toggle. */}
        {collapsible && (
          <Button small onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={detailsId}>
            {t(open ? "barHide" : "barDetails")}
          </Button>
        )}
      </span>
      {access.list}
      {/* Below Stop, so Stop keeps its place. */}
      <KeepAwakeBarButton host={host} view={view} />
      {grantFailed && (
        <span className="row s13" style={{ gap: 8, flex: "1 1 100%" }}>
          <span className="grow" role="alert">
            {t(`grantFailed.${grantFailed}`)}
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
 * Ending one grant: a button for the only live one, or one that opens the list to choose from.
 * The host ends it at once; the row stays, as "Ending…", until the host's list drops it. It
 * can only take access away, so it asks no confirmation.
 */
function useEndAccess(
  host: ComputerUseHost,
  computer: readonly ComputerUseLiveGrant[] | undefined,
  virtual: readonly ComputerUseLiveGrant[] | undefined,
  bar: { current: HTMLElement | null },
): { button: ReactNode; list: ReactNode } {
  const t = useT(computerUseMessages);
  const locale = useLocale();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [ending, setEnding] = useState<ReadonlySet<string>>(new Set());
  const rows = host.stopGrant
    ? [
        ...(computer ?? []).map((grant) => ({ grant, scope: "barScopeComputer" as const })),
        ...(virtual ?? []).map((grant) => ({ grant, scope: "barScopeVirtual" as const })),
      ]
    : [];
  // A list opened once does not open by itself when a second grant arrives later.
  if (open && rows.length < 2) setOpen(false);
  const live = rows.map((r) => r.grant.grantId).join(" ");
  useEffect(() => {
    const ids = new Set(live.split(" "));
    if (![...ending].some((id) => !ids.has(id))) return;
    setEnding(new Set([...ending].filter((id) => ids.has(id))));
    // The pressed button left with its grant: keep the keyboard on the bar.
    if (document.activeElement === document.body) bar.current?.focus();
  }, [live, ending, bar]);
  const endButton = (grantId: string, describedBy?: string) => {
    const pending = ending.has(grantId);
    return (
      <Button
        small
        aria-disabled={pending || undefined}
        aria-describedby={describedBy}
        onClick={() => {
          if (pending) return;
          setEnding(new Set(ending).add(grantId));
          host.stopGrant?.(grantId);
        }}
      >
        {t(pending ? "ending" : "endAccess")}
      </Button>
    );
  };
  const only = rows.length === 1 ? rows[0] : undefined;
  if (only) return { button: endButton(only.grant.grantId), list: null };
  if (rows.length === 0) return { button: null, list: null };
  return {
    button: (
      <Button small onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={listId}>
        {t("endAccessChoose")}
      </Button>
    ),
    list: (
      <ul id={listId} className="cu-access" aria-label={t("accessList")} hidden={!open}>
        {rows.map(({ grant, scope }) => {
          const lineId = `${listId}-${grant.grantId}`;
          return (
            <li key={grant.grantId} className="row wrap s13">
              <span id={lineId} className="grow">
                {grantLine({ ...grant, liveGrants: 1, liveAgents: 1 }, locale, t, scope)}
              </span>
              {endButton(grant.grantId, lineId)}
            </li>
          );
        })}
      </ul>
    ),
  };
}

/**
 * The virtual screen's part of the bar: who has access to it, or that it is stopped or paused.
 * Nothing while it only waits to be asked.
 */
function VirtualScreenLine({ screen }: { screen: ComputerUseVirtualScreen }) {
  const t = useT(computerUseMessages);
  const locale = useLocale();
  const line = screen.stopped
    ? t("stateStopped")
    : screen.paused
      ? t("statePaused")
      : screen.activeGrant
        ? grantLine(screen.activeGrant, locale, t, "barScopeVirtual")
        : null;
  if (!line) return null;
  return (
    <span className="s13" style={{ overflowWrap: "anywhere" }}>
      {t("barVirtual")} {line}
    </span>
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
