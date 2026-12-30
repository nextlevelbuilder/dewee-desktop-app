import { type GateReason, relayCodeOf } from "@dewee/core";
import { ariaKeyShortcut, Dialog, formatShortcut, Icon, Skeleton, StateNotice } from "@dewee/ui";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, useId, useLayoutEffect, useMemo, useRef } from "react";
import { Link } from "react-router";
import { useAvailability, useGateReason, useRuntime, useT } from "../../runtime";
import { RunTimeline } from "../../screens/mcp-task/run-timeline";
import { isComposingKey } from "../../shared/composing-key";
import { focusedControl } from "../../shared/focused-control";
import { useRetryInPlace } from "../../shared/retry-action";
import { shellMessages } from "../../shell/messages";
import { laneMessages } from "../agents/messages";
import { canQuery, useRunTimeline } from "../work/hooks";
import { workMessages } from "../work/messages";
import { SignInAgain, TechDetails } from "../work/parts";
import { useWorkSignedOut } from "../work/signed-out";
import { buildRunView } from "../work/timeline";
import { runStepsMessages } from "./messages";
import { StepsResizeHandle, useDockedWidth } from "./steps-panel-resize";

/**
 * Whether an agent reply's steps can be offered: the work group is live, or this sign-in only
 * lacks its scope, where opening explains signing in again and reads nothing. Switched off,
 * forbidden or not served: no "View steps" at all. Demo builds offer none either: their runs
 * have no recorded steps to show.
 *
 * The run timeline read belongs to the server's `work` entry, and `tasks` is gated by exactly
 * that entry (`SERVER_ENTRIES.tasks` in `@dewee/core` server-capabilities). Should `tasks` ever
 * map to another or a narrower entry, this gate (and `RunStepsBody`) must follow the entry the
 * timeline read is served under, not `tasks`.
 */
export function useRunStepsOffered(): boolean {
  const live = useAvailability("tasks") === "live";
  const reason = useGateReason("tasks");
  return live || reason === "scope-required";
}

/** Why the work group is not live, as the steps panel explains it; undefined while it is. */
function GatedSteps({ reason }: { reason: GateReason | undefined }) {
  const t = useT(runStepsMessages);
  const tl = useT(laneMessages);
  const tw = useT(workMessages);
  const ts = useT(shellMessages);
  const { capabilities } = useRuntime();
  switch (reason) {
    case "pending":
      return <Skeleton lines={3} />;
    case "signed-out":
      return <StateNotice title={tl("signedOutTitle")} body={tl("signedOutBody")} action={<SignInAgain />} />;
    case "scope-required":
      return <StateNotice title={t("scopeTitle")} body={t("scopeBody")} action={<SignInAgain />} />;
    case "unreachable":
      return (
        <StateNotice
          tone="bad"
          title={t("uncheckedTitle")}
          body={t("uncheckedBody")}
          action={
            capabilities.refresh ? (
              <button type="button" className="btn btn-sm" onClick={() => capabilities.refresh?.()}>
                {t("tryAgain")}
              </button>
            ) : undefined
          }
        />
      );
    case "forbidden":
      return <StateNotice title={tw("noAccess")} body={tw("noAccessBody")} />;
    case "workspace-inactive":
      return <StateNotice title={ts("capInactiveTitle")} body={ts("capInactiveBody")} />;
    case "no-access":
      return <StateNotice tone="bad" title={tl("notMemberTitle")} body={tl("notMemberBody")} />;
    default:
      return <StateNotice title={t("offTitle")} body={t("offBody")} />;
  }
}

/** The run's served steps, or the state that explains why they cannot be shown. */
function RunStepsBody({ runId }: { runId: string }) {
  const t = useT(runStepsMessages);
  const tl = useT(laneMessages);
  const on = canQuery(useAvailability("tasks"));
  const reason = useGateReason("tasks");
  const signedOut = useWorkSignedOut();
  const timeline = useRunTimeline(runId, on && !signedOut);
  const shown = useRetryInPlace(timeline);
  const traceOn = useAvailability("audit") === "live";
  const view = useMemo(() => buildRunView(timeline.data?.items ?? [], timeline.data?.more), [timeline.data]);
  const scopeNotice = <StateNotice title={t("scopeTitle")} body={t("scopeBody")} action={<SignInAgain />} />;

  if (signedOut) return <StateNotice title={tl("signedOutTitle")} body={tl("signedOutBody")} action={<SignInAgain />} />;
  if (!on) return <GatedSteps reason={reason} />;
  // The work scope missing from this sign-in, reported by the read itself rather than the map.
  if (shown.failed && relayCodeOf(shown.error) === "scope_required") return scopeNotice;
  // Steps are recorded after the reply, without holding it up, so a fresh read may not hold them yet.
  const checkAgain = (
    <button type="button" className="btn btn-sm" aria-disabled={shown.busy || undefined} onClick={shown.busy ? undefined : shown.retry}>
      {t("checkAgain")}
    </button>
  );
  const notFound = <StateNotice title={t("notFoundTitle")} body={t("notFoundBody")} action={checkAgain} />;
  return (
    <>
      <RunTimeline
        framed={false}
        expandable
        steps={view.steps}
        loading={timeline.isPending && !shown.failed}
        failed={shown.failed}
        error={shown.error}
        onRetry={shown.retry}
        busy={shown.busy}
        // The server answers not_found when no entry is visible, so an answer with none left
        // means every entry it sent was unreadable; with only the run's status entries (its start,
        // and its end once recorded), none of them is a step, and the rest may still be on their way.
        empty={
          timeline.data?.items.length === 0 ? (
            t("unreadable")
          ) : (
            <StateNotice title={t("emptyTitle")} body={t("empty")} action={checkAgain} />
          )
        }
        notFound={notFound}
        more={timeline.data?.more}
      />
      {traceOn && timeline.data?.traceId && (
        <Link className="s13" to={`/audit/${timeline.data.traceId}`} style={{ alignSelf: "flex-start" }}>
          {t("openTrace")}
        </Link>
      )}
      <TechDetails rows={[{ label: t("idRun"), value: runId }]} />
    </>
  );
}

/** A text field that already holds something; Escape there must not throw the panel away. */
function holdsText(target: EventTarget | null): boolean {
  return (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value !== "";
}

/** Where focus goes once the control that opened the steps is gone. */
const composer = () => document.querySelector<HTMLElement>(".cv-room .cv-main textarea");

/**
 * The steps of the run that wrote an agent reply, read from the served run timeline: a side
 * panel beside the conversation on wide windows, whose width the person can change, and a
 * full-height sheet on narrow ones. Escape from inside closes it, and focus returns to the
 * control that opened it.
 */
export function RunStepsPanel({
  runId,
  opener,
  onClose,
  variant = "panel",
}: {
  runId: string;
  /** The control that opened the steps, where focus returns; else the focused element. */
  opener?: RefObject<HTMLElement | null>;
  onClose(): void;
  variant?: "panel" | "sheet";
}) {
  const t = useT(runStepsMessages);
  const titleId = useId();
  const panelId = useId();
  const closeLabel = t("close", { key: formatShortcut("Esc") });
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef(opener);
  openerRef.current = opener;
  const { width, max } = useDockedWidth(ref, variant === "panel");

  // The side panel takes focus when it opens and, if it still held focus when it closes, gives
  // it back to the control that opened it, or to the composer once that control is gone (the
  // reply re-rendered as its history copy, say). The sheet takes and holds focus on its own.
  // The opener is read once, on mount: a host showing another reply's steps keys the panel by
  // its run.
  useLayoutEffect(() => {
    if (variant !== "panel") return;
    const back = openerRef.current?.current ?? focusedControl();
    closeRef.current?.focus();
    const panel = ref.current;
    return () => {
      const now = document.activeElement;
      if (now && now !== document.body && !panel?.contains(now)) return;
      for (const el of [back, composer()]) {
        if (el?.isConnected && !panel?.contains(el)) {
          el.focus();
          if (document.activeElement === el) return;
        }
      }
    };
  }, [variant]);

  const content: ReactNode = (
    <div className="col" style={{ padding: 12, gap: 12, flex: 1, overflow: "auto" }}>
      <p className="small muted" style={{ margin: 0 }}>
        {t("intro")}
      </p>
      <RunStepsBody runId={runId} />
    </div>
  );

  if (variant === "sheet") {
    // The same way back as the panel's. Where the window grew instead, the docked panel is
    // already there and keeps the focus it took.
    const returnFocus = () => {
      if (closeRef.current) return closeRef.current;
      const back = openerRef.current?.current;
      return back?.isConnected ? back : composer();
    };
    return (
      <Dialog open full onClose={onClose} title={t("title")} returnFocus={returnFocus}>
        <div className="apphead">
          <h2 className="h3 grow" style={{ margin: 0 }}>
            {t("title")}
          </h2>
          <button type="button" className="btn-g" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
        {content}
      </Dialog>
    );
  }

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e.nativeEvent) || holdsText(e.target)) return;
    e.preventDefault();
    onClose();
  };
  return (
    <aside ref={ref} id={panelId} className="apppanel cv-steps" style={{ width }} aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <StepsResizeHandle panelId={panelId} width={width} max={max} />
      <div className="apphead">
        <h2 id={titleId} className="s13 grow" style={{ margin: 0 }}>
          {t("title")}
        </h2>
        <button
          ref={closeRef}
          type="button"
          className="btn-g"
          aria-label={closeLabel}
          aria-keyshortcuts={ariaKeyShortcut("Esc")}
          title={closeLabel}
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      {content}
    </aside>
  );
}
