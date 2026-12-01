import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { type Board, type BoardCard, boardSize, buildBoard, COLUMNS, type ColumnId } from "../../features/work/board";
import { formatWhen } from "../../features/work/format";
import { canQuery, useApprovals, useNativeTasks, useTeams, useTeamTasks } from "../../features/work/hooks";
import { DisabledAction, LoadError, Segmented, StatusChip, WorkDemoBadge } from "../../features/work/parts";
import { useWorkSamples } from "../../features/work/samples";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { tasksMessages } from "./messages";
import { cardHref, TaskCard, useCardContext } from "./task-card";

type Scope = "mine" | "all";
type View = "board" | "list";
const COLUMN_TONE = { waiting: "warn", running: "accent", review: "neutral", done: "ok" } as const;

export default function TasksScreen() {
  const t = useT(tasksMessages);
  const { demo } = useRuntime();
  const userId = useSession((s) => s.user?.id);
  const [params, setParams] = useSearchParams();
  const scope: Scope = params.get("scope") === "mine" ? "mine" : "all";
  const view: View = params.get("view") === "list" ? "list" : "board";
  const tasksOn = canQuery(useAvailability("tasks"));
  const approvals = useApprovals(canQuery(useAvailability("approvals")));
  const native = useNativeTasks(tasksOn);
  const teams = useTeams(tasksOn);
  const teamId = params.get("team") ?? teams.data?.[0]?.id;
  const teamTasks = useTeamTasks(teamId, tasksOn);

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
        approvals: approvals.data ?? [],
        native: native.data ?? [],
        team: teamTasks.data ?? [],
        mineUserId: scope === "mine" ? (userId ?? "") : undefined,
      }),
    [approvals.data, native.data, teamTasks.data, scope, userId],
  );
  const loading = tasksOn && (native.isPending || teams.isPending);
  const primaryError = native.isError ? native : approvals.isError ? approvals : null;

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
                {teams.data?.map((tm) => (
                  <option key={tm.id} value={tm.id}>
                    {tm.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Segmented<View>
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
      {primaryError && <LoadError error={primaryError.error} onRetry={() => primaryError.refetch()} />}
      {(teams.isError || teamTasks.isError) && <p className="small muted">{t("teamsError")}</p>}
      {teams.data?.length === 0 && <p className="small muted">{t("noTeams")}</p>}
      {!loading && !primaryError && boardSize(board) === 0 ? (
        <StateNotice
          title={t("emptyTitle")}
          body={t("emptyBody")}
          action={
            <Link className="btn" to="/chat">
              {t("emptyAction")}
            </Link>
          }
        />
      ) : view === "board" ? (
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

function ListView({ board, loading }: { board: Board; loading: boolean }) {
  const t = useT(tasksMessages);
  if (loading) return <Skeleton lines={4} />;
  const cards = COLUMNS.flatMap((c) => board[c]);
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 560 }}>
        <thead>
          <tr>
            <th scope="col">{t("thTask")}</th>
            <th scope="col">{t("thStatus")}</th>
            <th scope="col">{t("thAgent")}</th>
            <th scope="col">{t("thUpdated")}</th>
          </tr>
        </thead>
        <tbody>
          {cards.map((card) => (
            <ListRow key={card.key} card={card} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ListRow({ card }: { card: BoardCard }) {
  const locale = useLocale();
  const ctx = useCardContext(card);
  return (
    <tr>
      <td>
        {ctx.ref && <span className="mono small muted">{ctx.ref} </span>}
        <Link to={cardHref(card)}>{card.title}</Link>
      </td>
      <td>
        <StatusChip status={card.status} />
      </td>
      <td>{ctx.who ?? "—"}</td>
      <td className="small">{card.updatedAt ? formatWhen(card.updatedAt, locale) : "—"}</td>
    </tr>
  );
}
