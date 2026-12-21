import { relayCodeOf } from "@dewee/core";
import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useMemo } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { LoadError } from "../../features/agents/ui";
import { CopyId, DisabledAction, WorkDemoBadge } from "../../features/work/parts";
import { useSampleState } from "../../features/work/samples";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { withdraws } from "../../shared/held-read";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import {
  type ActivityActor,
  type ActivityRow,
  formatAuditTime,
  OUTCOME_FILTERS,
  type OutcomeFilter,
  parseOutcomeFilter,
  rowKeys,
} from "./activity";
import { auditMessages } from "./messages";
import { SettingsNav } from "./settings-nav";
import { traceIdOf } from "./trace";
import { BackToLog, TraceView } from "./trace-detail";
import { useActivity } from "./use-activity";

const OUTCOME_TONE = { succeeded: "ok", failed: "bad", denied: "bad", unknown: "warn" } as const;
const KNOWN_ACTORS = new Set(["user", "agent", "system"]);
const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

/** The page frame both builds share: settings navigation, title, the export action switched off. */
function Frame({ badge, children }: { badge?: ReactNode; children: ReactNode }) {
  const t = useT(auditMessages);
  return (
    <main className="main" style={{ display: "flex", flexWrap: "wrap", alignItems: "stretch" }}>
      <SettingsNav />
      <section
        aria-labelledby="audit-title"
        style={{
          flex: "999 1 600px",
          minWidth: 0,
          padding: "26px clamp(16px, 3vw, 32px)",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="grow">
            <div className="row">
              <div className="eyebrow">{t("eyebrow")}</div>
              {badge}
            </div>
            <h1 id="audit-title" className="h1" style={{ marginTop: 6 }}>
              {t("title")} <span className="em">{t("titleEm")}</span>
            </h1>
          </div>
          {/* The server serves no export to this client: shown switched off, with the reason. */}
          <DisabledAction label={t("exportCsv")} reason={t("exportOff")} />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {children}
      </section>
    </main>
  );
}

/** The result filter, kept in the address (`?outcome=`). Each outcome is a word, never a colour alone. */
function OutcomeFilters({ value }: { value: OutcomeFilter }) {
  const t = useT(auditMessages);
  const [, setParams] = useSearchParams();
  const choose = (f: OutcomeFilter) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (f === "all") next.delete("outcome");
      else next.set("outcome", f);
      return next;
    });
  return (
    <fieldset className="row wrap" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
      <legend className="sr">{t("resultFilter")}</legend>
      {OUTCOME_FILTERS.map((f) => (
        <button
          key={f}
          type="button"
          className={f === value ? "chip" : "chip chip-n"}
          aria-pressed={f === value}
          onClick={() => choose(f)}
          style={{ cursor: "pointer", border: 0 }}
        >
          {t(`filter.${f}`)}
        </button>
      ))}
    </fieldset>
  );
}

function Who({ actor }: { actor: ActivityActor | undefined }) {
  const t = useT(auditMessages);
  if (!actor) return <span className="muted">{t("actorNone")}</span>;
  const kind = KNOWN_ACTORS.has(actor.kind)
    ? t(`actor.${actor.kind as "user" | "agent" | "system"}`)
    : t("actorOther", { kind: actor.kind });
  if (actor.name) {
    return (
      <span className="col" style={{ gap: 2 }}>
        <span>{actor.name}</span>
        <span className="small muted">{kind}</span>
      </span>
    );
  }
  // No display name: the kind, with the id only behind its copy control.
  return (
    <span className="col" style={{ gap: 2 }}>
      <span>{kind}</span>
      {actor.id && <CopyId value={actor.id} label={t("actorId")} />}
    </span>
  );
}

/**
 * A row's trace: on a live log, a link to its trace view beside the copy control, when the
 * reference is a trace id this client can ask for; otherwise the id behind its copy control only.
 */
function TraceCell({ row, linked }: { row: ActivityRow; linked: boolean }) {
  const t = useT(auditMessages);
  const { search } = useLocation();
  if (!row.traceRef) return <span className="muted">{t("noTrace")}</span>;
  const id = linked ? traceIdOf(row.traceRef) : undefined;
  return (
    <span className="col" style={{ gap: 4 }}>
      {id && (
        <Link to={`/audit/${id}${search}`} aria-label={t("openTraceFor", { action: row.action || t("noAction") })}>
          {t("openTrace")}
        </Link>
      )}
      <CopyId value={row.traceRef} label={t("thTrace")} />
    </span>
  );
}

function ActivityTable({ rows, linkTraces = false }: { rows: ActivityRow[]; linkTraces?: boolean }) {
  const t = useT(auditMessages);
  const locale = useLocale();
  const now = new Date();
  const keys = rowKeys(rows);
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 760 }}>
        <thead>
          <tr>
            <th scope="col">{t("thTime")}</th>
            <th scope="col">{t("thWho")}</th>
            <th scope="col">{t("thAction")}</th>
            <th scope="col">{t("thResult")}</th>
            <th scope="col">{t("thTrace")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={keys[i]}>
              <td className="mono">{r.at ? formatAuditTime(r.at, locale, now) : r.time}</td>
              <td>
                <Who actor={r.actor} />
              </td>
              <td>
                {r.action ? <span className="mono">{r.action}</span> : <span className="muted">{t("noAction")}</span>} →{" "}
                {r.target.type || <span className="muted">{t("noTarget")}</span>}
                {r.target.id && (
                  <div>
                    <CopyId value={r.target.id} label={t("targetId")} />
                  </div>
                )}
              </td>
              <td>
                <Chip tone={OUTCOME_TONE[r.outcome]}>{t(`result.${r.outcome}`)}</Chip>
              </td>
              <td>
                <TraceCell row={r} linked={linkTraces} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A failed activity read. A member the server refuses is told who can give access, without a
 * retry: the refusal is an answer, not a failure. Every other failure uses the shared notice.
 */
function AuditLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useT(auditMessages);
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  if (failure.kind === "denied" && relayCodeOf(error) !== "scope_required" && !failure.noAnswer) {
    return (
      <StateNotice
        title={tl("deniedTitle")}
        body={t("deniedBody")}
        action={
          <Link className="btn" to="/settings">
            {t("offAction")}
          </Link>
        }
      />
    );
  }
  return <LoadError error={error} onRetry={onRetry} />;
}

/** A passing failure: what was read stays, with a note and, where it helps, a retry. */
function Note({ text, error, onRetry }: { text: string; error: unknown; onRetry: () => void }) {
  const failure = useReadFailure(error);
  return (
    <div className="row wrap small muted" role="status">
      <span className="grow">{text}</span>
      {failure.retryable && <RetryAction failure={failure} error={error} onRetry={onRetry} className="btn btn-sm" />}
    </div>
  );
}

/**
 * The server's activity feed for this person and workspace, under the result filter. A refusal or
 * the group switched off replaces the rows (nothing read before stays visible, even after a later
 * passing failure); a passing failure keeps them with a note.
 */
function LiveActivity() {
  const t = useT(auditMessages);
  const [params] = useSearchParams();
  const outcome = parseOutcomeFilter(params.get("outcome"));
  const feed = useActivity(outcome);
  const { failure, more } = feed;
  let body: ReactNode;
  if (feed.isPending) body = <Skeleton lines={5} />;
  else if (feed.isError && (withdraws(failure) || !feed.data)) {
    body = <AuditLoadError error={feed.error} onRetry={() => void refetchPressed(feed)} />;
  } else {
    const { rows, unreadSources } = feed.data ?? { rows: [], unreadSources: [] };
    const sources = unreadSources.map((s) => (s === "runtime" || s === "audit" ? t(`source.${s}`) : s)).join(", ");
    body = (
      <>
        {feed.stale && <Note text={t("stale")} error={feed.error} onRetry={() => void refetchPressed(feed)} />}
        {sources && (
          <div className="row small muted" role="status">
            {t("partial", { sources })}
          </div>
        )}
        {rows.length > 0 ? (
          <ActivityTable rows={rows} linkTraces />
        ) : more ? (
          // The server filters each window it reads, so an empty page can still have older rows.
          <div className="row small muted" role="status">
            {outcome === "all" ? t("emptyWindow") : t("emptyWindowFiltered")}
          </div>
        ) : sources ? (
          <StateNotice title={t("emptyPartial")} />
        ) : (
          <StateNotice title={t("emptyTitle")} body={outcome === "all" ? t("emptyBody") : t("emptyFiltered")} />
        )}
        {/* A passing failure of "Show more" keeps the rows already read. */}
        {more?.failed ? (
          <Note text={t("moreFailed")} error={feed.error} onRetry={() => void more.load()} />
        ) : (
          more && (
            <div className="row">
              <button
                type="button"
                className="btn"
                aria-disabled={more.loading || undefined}
                onClick={() => {
                  if (!more.loading) void more.load();
                }}
              >
                {more.loading ? t("loadingMore") : t("showMore")}
              </button>
            </div>
          )
        )}
      </>
    );
  }
  return (
    <>
      <OutcomeFilters value={outcome} />
      {body}
    </>
  );
}

/** A demo build: clearly labelled sample rows, filtered here, with nothing sent. */
function DemoActivity() {
  const t = useT(auditMessages);
  const locale = useLocale();
  const [params] = useSearchParams();
  const outcome = parseOutcomeFilter(params.get("outcome"));
  const sampleState = useSampleState("audit", loadSamples);
  const samples = sampleState.data;
  const rows = useMemo(() => samples?.demoActivityRows() ?? [], [samples]);
  const visible = outcome === "all" ? rows : rows.filter((r) => r.outcome === outcome);
  if (sampleState.loading) return <Skeleton lines={5} />;
  if (!samples) return <Unavailable />;
  return (
    <>
      <OutcomeFilters value={outcome} />
      {visible.length === 0 ? <StateNotice title={t("emptyTitle")} body={t("emptyFiltered")} /> : <ActivityTable rows={visible} />}
      <div className="small muted">
        {t("privacy")} {samples.DEMO_RETENTION[locale]}
      </div>
    </>
  );
}

function Unavailable() {
  const t = useT(auditMessages);
  return (
    <StateNotice
      title={t("offTitle")}
      body={t("offBody")}
      action={
        <Link className="btn" to="/settings">
          {t("offAction")}
        </Link>
      }
    />
  );
}

/**
 * `/audit/{traceId}` on a live log. An id that is not a bare UUID names no trace: nothing is
 * asked of the server.
 */
function LiveTrace({ raw }: { raw: string }) {
  const t = useT(auditMessages);
  const tl = useT(laneMessages);
  const { search } = useLocation();
  const traceId = traceIdOf(raw);
  if (traceId) return <TraceView key={traceId} traceId={traceId} />;
  return (
    <>
      <BackToLog search={search} />
      <StateNotice title={tl("notFoundTitle")} body={t("traceNotFound")} />
    </>
  );
}

/**
 * Audit log: every attempt with its result and trace. While the server reports the activity group
 * on for this person, the rows are the server's activity feed and a row's trace opens at
 * `/audit/{traceId}`; a demo build shows labelled sample rows, with no trace to open; anything
 * else explains that the log is not available. Export is not served to this client and stays
 * switched off with its reason.
 */
export default function AuditScreen() {
  const { demo } = useRuntime();
  const live = useAvailability("audit") === "live";
  const { traceId } = useParams();
  let body: ReactNode;
  if (live) body = traceId === undefined ? <LiveActivity /> : <LiveTrace raw={traceId} />;
  else body = demo && traceId === undefined ? <DemoActivity /> : <Unavailable />;
  return <Frame badge={demo && !live ? <WorkDemoBadge /> : undefined}>{body}</Frame>;
}
