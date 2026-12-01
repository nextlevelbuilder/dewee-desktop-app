import { Button, Skeleton, StateNotice } from "@dewee/ui";
import { useCallback, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { type BoardCard, nativeCard, teamCard } from "../../features/work/board";
import { canQuery, useNativeTask, usePendingStops, useRunTimeline, useTeamTask } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import { DisabledAction, LoadError, StatusChip, TechDetails, WorkDemoBadge } from "../../features/work/parts";
import { useSamples, useWorkSamples } from "../../features/work/samples";
import { buildRunView } from "../../features/work/timeline";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { McpForm } from "./mcp-form";
import { mcpTaskMessages } from "./messages";
import { AuthorityPanel, McpAppFrame, NextStep } from "./panels";
import { RunTimeline } from "./run-timeline";
import { StopDialog } from "./stop-dialog";

const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

export default function McpTaskScreen() {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const { demo } = useRuntime();
  const taskId = useParams().taskId ?? "";
  const teamId = useSearchParams()[0].get("team") ?? "";
  const on = canQuery(useAvailability("tasks"));
  const native = useNativeTask(taskId, on && teamId === "");
  const team = useTeamTask(teamId, taskId, on && teamId !== "");
  const query = teamId ? team : native;
  const timeline = useRunTimeline(native.data?.runId, on && !!native.data);
  const view = useMemo(() => buildRunView(timeline.data ?? []), [timeline.data]);
  const [stopOpen, setStopOpen] = useState(false);
  const closeStop = useCallback(() => setStopOpen(false), []);
  const stopping = usePendingStops().has(taskId);
  const workSamples = useWorkSamples();
  const mcp = useSamples("mcp-task", loadSamples);

  const card: BoardCard | null = native.data ? nativeCard(native.data) : team.data ? teamCard(team.data) : null;
  const ctx = card ? workSamples?.DEMO_TASK_CONTEXT[card.id] : undefined;
  const sample = mcp && taskId === mcp.DEMO_MCP_TASK_ID ? mcp : null;

  if (query.isPending && on) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <Skeleton lines={5} />
      </main>
    );
  }
  if (!on || !card) {
    const notFound = (query.error as { code?: string } | null)?.code === "NOT_FOUND";
    return (
      <main className="main" style={{ padding: 28 }}>
        {query.isError && !notFound ? (
          <LoadError error={query.error} onRetry={() => query.refetch()} />
        ) : (
          <StateNotice
            title={t("notFound")}
            body={t("notFoundBody")}
            action={
              <Link className="btn" to="/tasks">
                {t("backToTasks")}
              </Link>
            }
          />
        )}
      </main>
    );
  }

  const ref = card.ref ?? ctx?.ref;
  const agent = ctx?.agent ?? card.agentKey;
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
          <h1 id="task-title" className="h2" style={{ margin: 0 }}>
            {card.title}
          </h1>
        </div>
        <StatusChip status={card.status}>
          {card.progress !== undefined ? t("progress", { status: tw(`status.${card.status}`), pct: card.progress }) : undefined}
        </StatusChip>
        <DisabledAction label={t("pause")} reason={t("pauseOff")} />
        {native.data ? (
          <Button onClick={() => setStopOpen(true)} disabled={!running || stopping} style={{ color: "var(--danger)" }}>
            {t("cancelTask")}
          </Button>
        ) : (
          <DisabledAction label={t("cancelTask")} reason={t("cancelOffTeam")} />
        )}
      </div>
      <div className="row" style={{ alignItems: "stretch", flex: 1, gap: 0, flexWrap: "wrap" }}>
        <RunTimeline
          steps={view.steps}
          planned={sample?.DEMO_PLANNED_STEPS ?? []}
          loading={!!native.data?.runId && timeline.isPending}
          error={timeline.isError}
          onRetry={() => timeline.refetch()}
          note={sample && view.steps.some((s) => s.state === "current") ? t("waitNote") : undefined}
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
          <TechDetails
            rows={[
              { label: tw("idTask"), value: card.id },
              { label: tw("idTrace"), value: native.data?.traceId },
              { label: tw("idSession"), value: native.data?.sessionKey },
            ]}
          />
        </section>
        <AuthorityPanel authority={sample?.DEMO_AUTHORITY} />
      </div>
      {native.data && <StopDialog task={native.data} open={stopOpen} onClose={closeStop} />}
    </main>
  );
}
