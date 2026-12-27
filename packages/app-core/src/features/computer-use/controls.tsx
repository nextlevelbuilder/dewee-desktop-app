import { ariaKeyShortcut, Button, Chip, formatShortcut, Icon, matchesShortcut, spokenShortcut } from "@dewee/ui";
import { useCallback, useEffect, useId } from "react";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { STOP_SHORTCUT, useDeviceControl } from "../../shell/device-control";
import { AGENT_SLOT, AgentLine, quotableName } from "./agent-name";
import { type ConsentAnswer, type ConsentRequest, type ControlLane, controlsEnabled, type LaneState, useLaneState } from "./control-lane";
import { computerUseMessages } from "./messages";

/**
 * PROPOSAL, dark. Trusted consent and stop controls for Computer Use (#16).
 *
 * These are the contents of the native trusted window, which this build does not include;
 * nothing mounts them, and they render nothing unless `controlsEnabled` holds, which no
 * build reaches today. They never grant anything themselves: an answer goes to the host,
 * and the Gateway and the broker decide. Existing read-only previews (`StopBar`, the
 * control-modes screen) are unrelated and unchanged.
 */
function useEnabled(): boolean {
  const { platform } = useRuntime();
  return controlsEnabled(platform, useAvailability("computer-use"));
}

export function ConsentPrompt({ request, onAnswer }: { request: ConsentRequest; onAnswer: (answer: ConsentAnswer) => void }) {
  const t = useT(computerUseMessages);
  const titleId = useId();
  const reasonId = useId();
  const enabled = useEnabled();
  if (!enabled) return null;
  const title = t(request.access === "control" ? "consentControl" : "consentObserve", {
    agent: AGENT_SLOT,
    resource: request.resourceLabel,
  });
  return (
    <section className="card pad col" aria-labelledby={titleId} style={{ gap: 10 }}>
      <div className="small sub">{t("consentLabel")}</div>
      <b id={titleId} style={{ fontSize: 16 }}>
        <AgentLine line={title} name={quotableName(request.agentName)} />
      </b>
      {request.actionLabels.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <span className="s13 sub">{t("consentActions")}</span>
          <ul className="row wrap" style={{ listStyle: "none", margin: 0, padding: 0, gap: 6 }}>
            {request.actionLabels.map((label) => (
              <li key={label}>
                <Chip tone="neutral">{label}</Chip>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="s13">{t(request.presence === "foreground" ? "consentForeground" : "consentBackground")}</div>
      <div className="s13 sub">{t("consentDuration", { minutes: request.durationMinutes })}</div>
      {request.reason?.trim() && (
        // Untrusted, agent-written text: kept apart from the trusted fields above, rendered
        // as a text node only (never markup or links), and bidi-isolated so it cannot
        // reorder the text around it.
        <figure className="col" aria-labelledby={reasonId} style={{ gap: 4, margin: 0 }}>
          <figcaption id={reasonId} className="s13 sub">
            {t("consentReasonLabel")}
          </figcaption>
          <blockquote
            dir="auto"
            className="s13"
            style={{
              margin: 0,
              padding: "6px 10px",
              borderInlineStart: "3px solid currentColor",
              unicodeBidi: "isolate",
              overflowWrap: "anywhere",
            }}
          >
            {request.reason}
          </blockquote>
          <span className="small muted">{t("consentReasonNote")}</span>
        </figure>
      )}
      <div className="small muted">{t("consentCheck")}</div>
      <div className="row">
        <Button className="grow" style={{ justifyContent: "center" }} onClick={() => onAnswer("deny")}>
          {t("deny")}
        </Button>
        <Button variant="primary" className="grow" style={{ justifyContent: "center" }} onClick={() => onAnswer("allow")}>
          {t("allow")}
        </Button>
      </div>
    </section>
  );
}

/**
 * The app-wide stop shortcut stops this lane first, in the capture phase. Stop is never
 * suppressed: while the shell's device stop lane has a session, the key is left for it too.
 * Only with no shell session is the key marked handled, so the shell does not also announce
 * that nothing was running.
 */
export function useLaneStopShortcut(onStop: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Never skip on defaultPrevented: another indicator (or anything else) marking the
      // key handled must not keep this lane running.
      if (!matchesShortcut(e, STOP_SHORTCUT)) return;
      onStop();
      if (!useDeviceControl.getState().session) e.preventDefault();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [onStop]);
}

const STATE_KEY = { running: "stateRunning", paused: "statePaused", stopped: "stateStopped" } as const;
const STATE_TONE = { running: "ok", paused: "warn", stopped: "neutral" } as const;

/**
 * Shows that an agent is active, with Pause/Resume and Stop. Stop and the shortcut call
 * the lane directly: a local call that never waits on the network, so it works offline.
 */
export function ActiveIndicator({ lane, agentName, resourceLabel }: { lane: ControlLane; agentName: string; resourceLabel: string }) {
  const enabled = useEnabled();
  if (!enabled) return null;
  return <ActiveIndicatorBody lane={lane} agentName={agentName} resourceLabel={resourceLabel} />;
}

function ActiveIndicatorBody({ lane, agentName, resourceLabel }: { lane: ControlLane; agentName: string; resourceLabel: string }) {
  const t = useT(computerUseMessages);
  const state: LaneState = useLaneState(lane);
  const stop = useCallback(() => lane.stop(), [lane]);
  useLaneStopShortcut(stop);
  const keys = formatShortcut(STOP_SHORTCUT);
  const detail = state === "running" ? t("running", { agent: agentName, resource: resourceLabel }) : t(state);
  return (
    <section className="cu-statusbar" aria-label={t("indicatorLabel")}>
      <span className="col" style={{ gap: 2, flex: "1 1 220px", minWidth: 0 }}>
        <span className="row" style={{ gap: 6 }}>
          <Chip tone={STATE_TONE[state]}>{t(STATE_KEY[state])}</Chip>
        </span>
        <span className="s13" role="status">
          {detail}
        </span>
      </span>
      {state !== "stopped" && (
        <span className="row">
          {state === "running" ? (
            <Button small onClick={() => lane.pause()}>
              {t("pause")}
            </Button>
          ) : (
            <Button small onClick={() => lane.resume()}>
              {t("resume")}
            </Button>
          )}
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
              {keys}
            </span>
            <span className="sr">{t("stopShortcut", { keys: spokenShortcut(STOP_SHORTCUT) })}</span>
          </button>
        </span>
      )}
    </section>
  );
}
