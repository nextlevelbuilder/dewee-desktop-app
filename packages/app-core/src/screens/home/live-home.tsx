import { formatNumber } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useUsageSummary } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { monthName } from "../../features/agents/usage-model";
import { useSessions } from "../../features/conversation/use-directory";
import { nativeCard, splitInboxTasks } from "../../features/work/board";
import { useActionableApprovals } from "../../features/work/clock";
import { formatWhen } from "../../features/work/format";
import { useApprovals, useNativeTasks, useWorkScope } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { Approval, NativeTask } from "../../features/work/parse";
import { SignInAgain, StatusChip } from "../../features/work/parts";
import { reviewLinkState } from "../../features/work/return-path";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { ReadRetry, type RetryableRead, useRetryInPlace } from "../../shared/retry-action";
import { CardEmpty, HomeCard } from "./home-card";
import { homeMessages } from "./messages";

/** How many rows a card shows; the card's own link opens the full list. */
const ROWS = 5;

interface Failed {
  error: unknown;
  busy: boolean;
  retry: () => void;
}

/**
 * One read as a card shows it. `ready` may carry the failure of a later read: what was read
 * stays, marked as possibly out of date. A refusal never keeps it, so nothing this person may no
 * longer see remains on screen.
 */
type ReadState = { state: "pending" } | { state: "offline" } | { state: "failed"; failed: Failed } | { state: "ready"; stale?: Failed };

function useReadState(query: RetryableRead & { data: unknown; fetchStatus: string }): ReadState {
  const { failed, error, busy, retry } = useRetryInPlace(query);
  const { retryable } = useReadFailure(error);
  if (failed) {
    const failure = { error, busy, retry };
    return query.data !== undefined && retryable ? { state: "ready", stale: failure } : { state: "failed", failed: failure };
  }
  if (query.data !== undefined) return { state: "ready" };
  // The read waits for a connection and starts by itself when one returns.
  return { state: query.fetchStatus === "paused" ? "offline" : "pending" };
}

/** What a read that has nothing to show says: loading, waiting for a connection, or why it failed. */
function ReadNotice({ read, failedText }: { read: ReadState; failedText: string }) {
  const t = useT(homeMessages);
  const tw = useT(workMessages);
  const failed = read.state === "failed" ? read.failed : read.state === "ready" ? read.stale : undefined;
  const { kind } = useReadFailure(failed?.error);
  if (read.state === "pending") return <Skeleton lines={3} />;
  if (read.state === "offline")
    return (
      <p className="sub s13 home-line" role="status">
        {t("cardOffline")}
      </p>
    );
  if (!failed) return null;
  const text =
    read.state === "ready"
      ? t("cardStale")
      : kind === "signed-out"
        ? tw("signedOut")
        : kind === "denied"
          ? tw("noAccess")
          : kind === "not-member"
            ? tw("notMember")
            : kind === "unreadable"
              ? tw("unreadable")
              : failedText;
  return (
    <div className="row wrap s13" role={read.state === "ready" ? "status" : "alert"}>
      <span className="grow">{text}</span>
      {kind === "signed-out" ? (
        <SignInAgain />
      ) : (
        <ReadRetry error={failed.error} onRetry={failed.retry} busy={failed.busy} className="btn btn-sm" />
      )}
    </div>
  );
}

/** One row that opens an item: tall enough to tap, its text wrapping rather than widening the page. */
function Row({ to, state, children }: { to: string; state?: unknown; children: ReactNode }) {
  return (
    <li>
      <Link to={to} state={state} className="row s13 st-plain-link home-row">
        {children}
      </Link>
    </li>
  );
}

const Rows = ({ children }: { children: ReactNode }) => <ul className="home-rows">{children}</ul>;

/** The work group's reads for Home, and how many items wait for this person when that is known. */
export interface HomeWork {
  approvals: Approval[];
  tasks: { needsMe: NativeTask[]; running: NativeTask[] };
  approvalsRead: ReadState;
  tasksRead: ReadState;
  /** Undefined until both reads answered, and while either may be out of date or is cut off. */
  count?: number;
}

/**
 * Approvals and the person's own tasks, counted the way the Inbox's "Needs me" counts them.
 * Approvals are read again while Home is visible, so one decided elsewhere leaves the list.
 */
export function useHomeWork(enabled: boolean): HomeWork {
  const approvalsQ = useApprovals(enabled, { live: true });
  const tasksQ = useNativeTasks(enabled);
  const approvalsRead = useReadState(approvalsQ);
  const tasksRead = useReadState(tasksQ);
  const actionable = useActionableApprovals(approvalsQ.data);
  const split = splitInboxTasks(tasksQ.data ?? []);
  const approvals = approvalsRead.state === "ready" ? actionable : [];
  const tasks = tasksRead.state === "ready" ? { needsMe: split.needsMe, running: split.waiting } : { needsMe: [], running: [] };
  const sure = (r: ReadState) => r.state === "ready" && !r.stale;
  const known = enabled && sure(approvalsRead) && sure(tasksRead) && !approvalsQ.more && !tasksQ.more;
  return { approvals, tasks, approvalsRead, tasksRead, ...(known ? { count: approvals.length + tasks.needsMe.length } : {}) };
}

function NeedsYou({ work }: { work: HomeWork }) {
  const t = useT(homeMessages);
  const scope = useWorkScope();
  const { approvals, tasks, approvalsRead, tasksRead } = work;
  const loading = approvalsRead.state === "pending" || tasksRead.state === "pending";
  const answered = approvalsRead.state === "ready" && tasksRead.state === "ready";
  const offline = approvalsRead.state === "offline" && tasksRead.state === "offline";
  const shownApprovals = approvals.slice(0, ROWS);
  const shownTasks = tasks.needsMe.slice(0, ROWS - shownApprovals.length);
  const total = approvals.length + tasks.needsMe.length;
  const hidden = total - shownApprovals.length - shownTasks.length;
  return (
    <HomeCard title={t("needsYou")} link={{ to: "/inbox", label: t("inbox") }} load={{ status: loading ? "pending" : "success" }}>
      {total > 0 && (
        <Rows>
          {shownApprovals.map((a) => (
            <Row key={`a:${a.id}`} to={`/inbox?review=${encodeURIComponent(a.id)}`} state={reviewLinkState(scope)}>
              <Chip tone="warn">{t("approval")}</Chip>
              <span className="grow home-text">{a.summary}</span>
            </Row>
          ))}
          {shownTasks.map((task) => (
            <Row key={`t:${task.id}`} to={`/tasks/${encodeURIComponent(task.id)}`}>
              <StatusChip status={nativeCard(task).status} />
              <span className="grow home-text">{task.subject}</span>
            </Row>
          ))}
        </Rows>
      )}
      {hidden > 0 && (
        <Link to="/inbox" className="small">
          {t("moreInInbox", { n: hidden })}
        </Link>
      )}
      {/* Said only when both reads answered: a read that failed may hold something that waits. */}
      {total === 0 && answered && <CardEmpty text={t("needsYouClear")} />}
      <ReadNotice read={approvalsRead} failedText={t("approvalsFailed")} />
      {!offline && <ReadNotice read={tasksRead} failedText={t("tasksFailed")} />}
    </HomeCard>
  );
}

function RunningWork({ work }: { work: HomeWork }) {
  const t = useT(homeMessages);
  const { tasksRead } = work;
  const { running } = work.tasks;
  return (
    <HomeCard
      title={t("running")}
      link={{ to: "/tasks", label: t("allTasks") }}
      load={{ status: tasksRead.state === "pending" ? "pending" : "success" }}
    >
      {running.length > 0 && (
        <Rows>
          {running.slice(0, ROWS).map((task) => (
            <Row key={task.id} to={`/tasks/${encodeURIComponent(task.id)}`}>
              <span className="grow home-main">
                <span className="home-text">{task.subject}</span>
                {task.step && <span className="small muted home-text">{task.step}</span>}
              </span>
              <Chip>{`${task.progress}%`}</Chip>
            </Row>
          ))}
        </Rows>
      )}
      {tasksRead.state === "ready" && running.length === 0 && <CardEmpty text={t("runningEmpty")} />}
      <ReadNotice read={tasksRead} failedText={t("tasksFailed")} />
    </HomeCard>
  );
}

function RecentConversations() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const sessions = useSessions();
  const read = useReadState(sessions);
  const list = read.state === "ready" ? (sessions.data ?? []) : [];
  return (
    <HomeCard
      title={t("conversations")}
      link={{ to: "/chat", label: t("allConversations") }}
      load={{ status: read.state === "pending" ? "pending" : "success" }}
    >
      {list.length > 0 && (
        <Rows>
          {list.slice(0, ROWS).map((s) => (
            <Row key={s.key} to={`/chat/${encodeURIComponent(s.key)}`}>
              <span className="grow home-text">{s.title}</span>
              {s.updatedAt && <span className="small muted">{formatWhen(new Date(s.updatedAt), locale)}</span>}
            </Row>
          ))}
        </Rows>
      )}
      {read.state === "ready" && list.length === 0 && (
        <CardEmpty text={t("conversationsEmpty")} action={{ to: "/chat/new", label: t("newConversation") }} />
      )}
      <ReadNotice read={read} failedText={t("conversationsFailed")} />
    </HomeCard>
  );
}

function SpendThisMonth() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const summary = useUsageSummary({ kind: "this-month" });
  const read = useReadState(summary);
  const data = read.state === "ready" ? summary.data : undefined;
  return (
    <HomeCard
      title={t("spend")}
      link={{ to: "/usage", label: t("spendDetails") }}
      load={{ status: read.state === "pending" ? "pending" : "success" }}
    >
      {data &&
        (data.spent === undefined ? (
          <CardEmpty text={t("spendNotReported")} />
        ) : (
          <div>
            <div className="h2">{data.currency ? formatMoney(data.spent, data.currency, locale) : formatNumber(data.spent, locale)}</div>
            {data.period && <div className="small muted">{monthName(data.period, locale)}</div>}
          </div>
        ))}
      <ReadNotice read={read} failedText={t("spendFailed")} />
    </HomeCard>
  );
}

/** Which cards this sign-in may show, each by its own capability. */
export interface HomeSections {
  work: boolean;
  chat: boolean;
  usage: boolean;
}

/**
 * Home from the reads the app already has: what waits for the person, their running work, recent
 * conversations and this month's spend. No server answers a single Home summary, so each card
 * loads, fails and retries on its own, and a card whose capability is not on sends nothing.
 */
export function LiveHome({ sections, work }: { sections: HomeSections; work: HomeWork }) {
  return (
    <div className="st-grid">
      {sections.work && <NeedsYou work={work} />}
      {sections.work && <RunningWork work={work} />}
      {sections.chat && <RecentConversations />}
      {sections.usage && <SpendThisMonth />}
    </div>
  );
}
