import { WORK_LIST_LIMIT } from "@dewee/core";
import { Chip, Segmented, Skeleton, StateNotice } from "@dewee/ui";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { type Board, boardSize, buildBoard, COLUMNS, type ColumnId } from "../../features/work/board";
import { useActionableApprovals } from "../../features/work/clock";
import { canQuery, useApprovals, useNativeTasks, useTeams, useTeamTasks } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import { DisabledAction, LoadError, WorkDemoBadge } from "../../features/work/parts";
import { useWorkSamples } from "../../features/work/samples";
import { useWorkSignedOut, WorkSignedOut } from "../../features/work/signed-out";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { ReadRetry, useRetryInPlace } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import { ListView } from "./list-view";
import { tasksMessages } from "./messages";
import { TaskCard } from "./task-card";

type Scope = "mine" | "all";
type View = "board" | "list";
const COLUMN_TONE = { waiting: "warn", running: "accent", review: "neutral", done: "ok" } as const;

export default function TasksScreen() {
  const t = useT(tasksMessages);
  const tw = useT(workMessages);
  const { demo } = useRuntime();
  const userId = useSession((s) => s.user?.id);
  const [params, setParams] = useSearchParams();
  const scope: Scope = params.get("scope") === "mine" ? "mine" : "all";
  const view: View = params.get("view") === "list" ? "list" : "board";
  const tasksOn = canQuery(useAvailability("tasks"));
  const approvalsOn = canQuery(useAvailability("approvals"));
  // Team tasks need team management (`work.teams`): a member without it reads only their own.
  const teamTasksOn = canQuery(useAvailability("team-tasks"));
  const teamsOn = tasksOn && teamTasksOn;
  const approvals = useApprovals(approvalsOn);
  // Waiting holds only the requests that can still be decided, as in the Inbox's Needs me. A
  // request that runs out of time while the board is open leaves the column at that moment.
  const actionable = useActionableApprovals(approvals.data);
  const native = useNativeTasks(tasksOn);
  const teams = useTeams(teamsOn);
  const teamId = params.get("team") ?? teams.data?.[0]?.id;
  const teamTasks = useTeamTasks(teamId, teamsOn);
  // A person's Try again keeps each notice (and the focused button) in place while it runs,
  // instead of the loading board replacing it.
  const approvalsShown = useRetryInPlace(approvals);
  const nativeShown = useRetryInPlace(native);
  const teamsShown = useRetryInPlace(teams);
  const teamTasksShown = useRetryInPlace(teamTasks);

  const set = (key: string, value: string | null) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (value === null) next.delete(key);
      else next.set(key, value);
      return next;
    });

  const board = useMemo(
    () =>
      buildBoard({
        approvals: actionable,
        native: native.data ?? [],
        team: teamTasks.data ?? [],
        mineUserId: scope === "mine" ? (userId ?? "") : undefined,
      }),
    [actionable, native.data, teamTasks.data, scope, userId],
  );
  // Nothing is read without a signed-in identity: where the screen would wait for data,
  // say so instead of loading forever.
  const signedOut = useWorkSignedOut();
  if (signedOut && (tasksOn || approvalsOn)) return <WorkSignedOut />;
  // A disabled query reports pending, so each source counts as loading only when it is on.
  // A source whose failure is held on screen during a retry is failed, not loading.
  const pending = (q: { isPending: boolean }, shown: { failed: boolean }) => q.isPending && !shown.failed;
  const loading =
    (tasksOn && pending(native, nativeShown)) ||
    (teamsOn && (pending(teams, teamsShown) || (!!teamId && pending(teamTasks, teamTasksShown)))) ||
    (approvalsOn && pending(approvals, approvalsShown));
  const primaryError = tasksOn && nativeShown.failed ? nativeShown : approvalsOn && approvalsShown.failed ? approvalsShown : null;
  const teamError = !teamsOn ? null : teamsShown.failed ? teamsShown : teamTasksShown.failed ? teamTasksShown : null;
  const empty = tasksOn && !loading && !primaryError && !teamError && boardSize(board) === 0;

  return (
    <main
      className="main"
      style={{ padding: "28px clamp(16px, 4vw, 32px)", display: "flex", flexDirection: "column", gap: 18 }}
      aria-labelledby="tasks-title"
    >
      <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
        <div className="grow">
          <div className="row">
            <div className="eyebrow">{t("eyebrow")}</div>
            {demo && <WorkDemoBadge />}
          </div>
          <h1 id="tasks-title" className="h1" style={{ marginTop: 6 }}>
            {t("title")} <span className="em">{t("titleEm")}</span>
          </h1>
        </div>
        <div className="row wrap" style={{ alignItems: "flex-start" }}>
          <Segmented<Scope>
            kind="toggles"
            label={t("scope")}
            value={scope}
            onChange={(v) => set("scope", v === "all" ? null : v)}
            options={[
              { value: "mine", label: t("mine") },
              { value: "all", label: t("all") },
            ]}
          />
          {(teams.data?.length ?? 0) > 1 && (
            <label className="row small" style={{ gap: 6 }}>
              {t("team")}
              <select className="input" style={{ width: "auto" }} value={teamId} onChange={(e) => set("team", e.target.value)}>
                {teams.data?.map((tm, i) => (
                  <option key={tm.id} value={tm.id}>
                    {tm.name || `${tw("untitledTeam")} ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Segmented<View>
            kind="toggles"
            label={t("view")}
            value={view}
            onChange={(v) => set("view", v === "board" ? null : v)}
            options={[
              { value: "board", label: t("board") },
              { value: "list", label: t("list") },
            ]}
          />
          <DisabledAction variant="primary" label={`+ ${t("newTask")}`} reason={t("newTaskOff")} />
        </div>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
      {(approvals.more || native.more || teamTasks.more) && (
        <p className="small muted" style={{ margin: 0 }}>
          {tw("listCapped", { n: WORK_LIST_LIMIT })}
        </p>
      )}
      {!tasksOn && (
        <StateNotice
          title={t("tasksOffTitle")}
          body={t("tasksOffBody")}
          action={
            <Link className="btn" to="/chat">
              {t("emptyAction")}
            </Link>
          }
        />
      )}
      {primaryError && (
        <LoadError
          error={primaryError.error}
          onRetry={primaryError.retry}
          busy={primaryError.busy}
          next={
            <Link className="btn" to="/chat">
              {t("emptyAction")}
            </Link>
          }
        />
      )}
      {teamError && (
        <StateNotice
          tone="warn"
          title={t("teamsErrorTitle")}
          body={t("teamsError")}
          action={<ReadRetry error={teamError.error} onRetry={teamError.retry} busy={teamError.busy} />}
        />
      )}
      {tasksOn && teams.data?.length === 0 && <p className="small muted">{t("noTeams")}</p>}
      {empty ? (
        <StateNotice
          title={t("emptyTitle")}
          body={t("emptyBody")}
          action={
            <Link className="btn" to="/chat">
              {t("emptyAction")}
            </Link>
          }
        />
      ) : !tasksOn && boardSize(board) === 0 ? null : view === "board" ? (
        <BoardView board={board} loading={loading} />
      ) : (
        <ListView board={board} loading={loading} />
      )}
    </main>
  );
}

function BoardView({ board, loading }: { board: Board; loading: boolean }) {
  const t = useT(tasksMessages);
  const locale = useLocale();
  const metrics = useWorkSamples()?.DEMO_METRICS;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(250px, 100%), 1fr))", gap: 16, alignItems: "start" }}>
      {COLUMNS.map((col: ColumnId) => (
        <section key={col} className="col" aria-labelledby={`col-${col}`}>
          <div className="row">
            <h2 id={`col-${col}`} style={{ font: "inherit", fontWeight: 600, margin: 0 }}>
              {t(`col.${col}`)}
            </h2>
            <Chip tone={COLUMN_TONE[col]}>
              {col === "done" && metrics ? t("thisWeek", { n: metrics.acceptedThisWeek }) : board[col].length}
            </Chip>
          </div>
          {loading ? (
            <Skeleton lines={2} />
          ) : board[col].length === 0 ? (
            <p className="small muted">{t("colEmpty")}</p>
          ) : (
            board[col].map((card) => <TaskCard key={card.key} card={card} />)
          )}
          {col === "done" && metrics && (
            <div className="card pad small muted">
              {t("median")} <b className="sub">{metrics.medianToAccept[locale]}</b>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
