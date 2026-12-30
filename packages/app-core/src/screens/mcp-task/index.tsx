import type { TeamReviewKind } from "@dewee/core";
import { Button, Skeleton, StateNotice } from "@dewee/ui";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { type BoardCard, nativeCard, teamCard } from "../../features/work/board";
import { canQuery, useNativeTask, useRunTimeline, useTeamTask, useWorkScope, type WorkScope } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import { DisabledAction, GuardedButton, LoadError, SignInAgain, StatusChip, TechDetails, WorkDemoBadge } from "../../features/work/parts";
import { useSamples, useWorkSamples } from "../../features/work/samples";
import { useWorkSignedOut, WorkSignedOut } from "../../features/work/signed-out";
import { buildRunView } from "../../features/work/timeline";
import { useAvailability, useGateReason, useRuntime, useT } from "../../runtime";
import { useRetryInPlace } from "../../shared/retry-action";
import { McpForm } from "./mcp-form";
import { mcpTaskMessages } from "./messages";
import { AuthorityPanel, McpAppFrame, NextStep } from "./panels";
import { ReviewDialog } from "./review-dialog";
import { RunTimeline } from "./run-timeline";
import { StopDialog } from "./stop-dialog";

const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

export default function McpTaskScreen() {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const { demo } = useRuntime();
  const taskId = useParams().taskId ?? "";
  const teamId = useSearchParams()[0].get("team") ?? "";
  const tasksOn = canQuery(useAvailability("tasks"));
  // A team task needs team management (`work.teams`) as well; without it the link says so
  // instead of reading a task the server refuses.
  const teamTasksOn = canQuery(useAvailability("team-tasks"));
  const teamOff = tasksOn && teamId !== "" && !teamTasksOn;
  const on = tasksOn && !teamOff;
  // The server admits a stop only from a workspace owner or admin whose sign-in includes workspace
  // controls. A person it would refuse gets no control; a sign-in without them says so.
  const stopOn = canQuery(useAvailability("task-stop"));
  const stopGate = useGateReason("task-stop");
  const native = useNativeTask(taskId, on && teamId === "");
  const team = useTeamTask(teamId, taskId, on && teamId !== "");
  const query = teamId ? team : native;
  const timeline = useRunTimeline(native.data?.runId, on && !!native.data);
  // A person's Try again keeps each notice (and the focused button) in place while it runs,
  // instead of a skeleton replacing it.
  const shown = useRetryInPlace(query);
  const timelineShown = useRetryInPlace(timeline);
  const view = useMemo(() => buildRunView(timeline.data?.items ?? [], timeline.data?.more), [timeline.data]);
  const traceOn = useAvailability("audit") === "live";
  const scope = useWorkScope();
  // The stop confirmation belongs to the session and the task it was opened for. It never
  // reopens for the next account, and Back or Forward to another task closes it rather
  // than retargeting it.
  const [stopOpenFor, setStopOpenFor] = useState<{ scope: WorkScope; taskId: string } | null>(null);
  const stopOpen = stopOpenFor !== null && stopOpenFor.scope === scope && stopOpenFor.taskId === native.data?.id;
  useEffect(() => {
    setStopOpenFor((open) => (open && open.taskId !== taskId ? null : open));
  }, [taskId]);
  const closeStop = useCallback(() => setStopOpenFor(null), []);
  // A review confirmation follows the same rule as the stop confirmation.
  const [reviewOpenFor, setReviewOpenFor] = useState<{ scope: WorkScope; taskId: string; decision: TeamReviewKind } | null>(null);
  const reviewDecision =
    reviewOpenFor !== null && reviewOpenFor.scope === scope && reviewOpenFor.taskId === team.data?.id ? reviewOpenFor.decision : null;
  useEffect(() => {
    setReviewOpenFor((open) => (open && open.taskId !== taskId ? null : open));
  }, [taskId]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const closeReview = useCallback(() => setReviewOpenFor(null), []);
  // The buttons that opened the review are gone once the task left review: focus goes to the title.
  const reviewReturnFocus = () => (team.data?.status === "in_review" ? null : headingRef.current);
  const cancelOffId = useId();
  const workSamples = useWorkSamples();
  const mcp = useSamples("mcp-task", loadSamples);

  const card: BoardCard | null = native.data ? nativeCard(native.data) : team.data ? teamCard(team.data) : null;
  const ctx = card ? workSamples?.DEMO_TASK_CONTEXT[card.id] : undefined;
  const sample = mcp && taskId === mcp.DEMO_MCP_TASK_ID ? mcp : null;
  // Nothing is read without a signed-in identity: where the screen would wait for data,
  // say so instead of loading forever.
  const signedOut = useWorkSignedOut();

  if (signedOut && on) return <WorkSignedOut />;
  if (query.isPending && on && !shown.failed) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <Skeleton lines={5} />
      </main>
    );
  }
  const backToTasks = (
    <Link className="btn" to="/tasks">
      {t("backToTasks")}
    </Link>
  );
  if (teamOff) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <StateNotice title={t("teamTasksOffTitle")} body={t("teamTasksOffBody")} action={backToTasks} />
      </main>
    );
  }
  if (!on) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <StateNotice
          title={t("tasksOffTitle")}
          body={t("tasksOffBody")}
          action={
            <Link className="btn" to="/chat">
              {t("openChat")}
            </Link>
          }
        />
      </main>
    );
  }
  if (!card) {
    const notFound = <StateNotice title={t("notFound")} body={t("notFoundBody")} action={backToTasks} />;
    return (
      <main className="main" style={{ padding: 28 }}>
        {shown.failed ? (
          <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} next={backToTasks} notFound={notFound} />
        ) : (
          notFound
        )}
      </main>
    );
  }

  const ref = card.ref ?? ctx?.ref;
  // Agent keys are identifiers, not names: show a neutral label and keep the key in technical details.
  const agent = ctx?.agent ?? (card.agentKey ? tw("agent") : undefined);
  const meta = [ref ? `${t("task")} ${ref}` : t("task"), agent, ctx?.forYou ? t("forYou") : null].filter(Boolean).join(" · ");
  const running = native.data?.state === "running";

  return (
    <main className="main" style={{ display: "flex", flexDirection: "column" }} aria-labelledby="task-title">
      <div
        className="row wrap"
        style={{ padding: "16px clamp(16px, 3vw, 28px)", borderBottom: "1px solid var(--rule)", background: "var(--surface)" }}
      >
        <Link to="/tasks" className="small">
          {t("back")}
        </Link>
        <div className="grow" style={{ minWidth: 220 }}>
          <div className="row">
            <span className="mono small muted">{meta}</span>
            {demo && <WorkDemoBadge />}
          </div>
          <h1 id="task-title" ref={headingRef} tabIndex={-1} className="h2" style={{ margin: 0 }}>
            {card.title}
          </h1>
        </div>
        <StatusChip status={card.status}>
          {card.progress !== undefined ? t("progress", { status: tw(`status.${card.status}`), pct: card.progress }) : undefined}
        </StatusChip>
        <DisabledAction label={t("pause")} reason={t("pauseOff")} />
        {team.data?.status === "in_review" && (
          <span className="row wrap" style={{ gap: 8 }}>
            {(["reject", "approve"] as const).map((decision) => (
              <Button
                key={decision}
                variant={decision === "approve" ? "primary" : "secondary"}
                onClick={() => setReviewOpenFor({ scope, taskId: team.data?.id ?? "", decision })}
              >
                {t(decision === "approve" ? "approveTask" : "rejectTask")}
              </Button>
            ))}
          </span>
        )}
        {native.data && !stopOn && stopGate === "forbidden" ? null : native.data && !stopOn && stopGate === "scope-required" ? (
          <span className="col" style={{ gap: 6, alignItems: "flex-start" }}>
            <DisabledAction label={t("cancelTask")} reason={t("cancelOffScope")} />
            <SignInAgain />
          </span>
        ) : native.data && !stopOn ? (
          <DisabledAction label={t("cancelTask")} reason={t("cancelOffUnserved")} />
        ) : native.data ? (
          <span className="col" style={{ gap: 2, alignItems: "flex-start" }}>
            <GuardedButton
              blocked={!running}
              describedBy={cancelOffId}
              onClick={() => setStopOpenFor({ scope, taskId: native.data?.id ?? "" })}
              style={{ color: "var(--danger)" }}
            >
              {t("cancelTask")}
            </GuardedButton>
            {!running && (
              <span id={cancelOffId} className="small muted">
                {t("cancelOffNotRunning")}
              </span>
            )}
          </span>
        ) : (
          <DisabledAction label={t("cancelTask")} reason={t("cancelOffTeam")} />
        )}
      </div>
      <div className="row" style={{ alignItems: "stretch", flex: 1, gap: 0, flexWrap: "wrap" }}>
        <RunTimeline
          steps={view.steps}
          planned={sample?.DEMO_PLANNED_STEPS ?? []}
          loading={!!native.data?.runId && timeline.isPending && !timelineShown.failed}
          failed={timelineShown.failed}
          error={timelineShown.error}
          onRetry={timelineShown.retry}
          busy={timelineShown.busy}
          next={backToTasks}
          note={sample && view.steps.some((s) => s.state === "current") ? t("waitNote") : undefined}
          more={timeline.data?.more}
          empty={!native.data ? t("teamSteps") : native.data.runId ? t("noSteps") : t("noRunLink")}
        />
        <section
          style={{
            flex: "999 1 480px",
            minWidth: 0,
            padding: "22px clamp(16px, 3vw, 28px)",
            display: "flex",
            flexDirection: "column",
            gap: 18,
          }}
        >
          {native.data?.description && (
            <p className="sub" style={{ margin: 0 }}>
              {native.data.description}
            </p>
          )}
          {sample ? (
            <>
              <McpForm server={sample.DEMO_FORM.server} title={sample.DEMO_FORM.title} schema={sample.DEMO_FORM.schema} />
              <McpAppFrame title={sample.DEMO_APP_TITLE} />
              <NextStep title={sample.DEMO_NEXT_STEP} />
            </>
          ) : (
            <p className="small muted">{t("mcpOff")}</p>
          )}
          {traceOn && timeline.data?.traceId && (
            <Link className="s13" to={`/audit/${timeline.data.traceId}`} style={{ alignSelf: "flex-start" }}>
              {t("openTrace")}
            </Link>
          )}
          <TechDetails
            rows={[
              { label: tw("idTask"), value: card.id },
              { label: tw("idAgent"), value: card.agentKey },
              { label: tw("idTrace"), value: native.data?.traceId },
              { label: tw("idSession"), value: native.data?.sessionKey },
            ]}
          />
        </section>
        <AuthorityPanel authority={sample?.DEMO_AUTHORITY} />
      </div>
      {team.data && <ReviewDialog task={team.data} decision={reviewDecision} onClose={closeReview} returnFocus={reviewReturnFocus} />}
      {native.data && <StopDialog task={native.data} open={stopOpen} onClose={closeStop} />}
    </main>
  );
}
