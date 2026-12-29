import { formatNumber, WORK_LIST_LIMIT } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useUsageSummary } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { monthName } from "../../features/agents/usage-model";
import { useSessions } from "../../features/conversation/use-directory";
import { useRoomIndex } from "../../features/rooms/directory";
import { nativeCard, splitInboxTasks } from "../../features/work/board";
import { useActionableApprovals } from "../../features/work/clock";
import { formatWhen } from "../../features/work/format";
import { useApprovals, useNativeTasks, useWorkScope } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { Approval, NativeTask } from "../../features/work/parse";
import { SignInAgain, StatusChip } from "../../features/work/parts";
import { reviewLinkState } from "../../features/work/return-path";
import { useConnectionState, useLocale, useT } from "../../runtime";
import { useWithdrawal, withdraws } from "../../shared/held-read";
import { readFailure } from "../../shared/read-failure";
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
 * One read as a card shows it. `ready` may carry the failure of a later read, or say that a later
 * read waits for a connection: what was read stays, marked as possibly out of date. A refusal
 * never keeps it, so nothing this person may no longer see remains on screen.
 */
type ReadState =
  | { state: "pending" }
  | { state: "offline" }
  | { state: "failed"; failed: Failed }
  | { state: "ready"; stale?: Failed | "offline" };

function useReadState(query: RetryableRead & { data: unknown; fetchStatus: string; errorUpdatedAt: number }): ReadState {
  const { failed, error, busy, retry } = useRetryInPlace(query);
  const failure = useWithdrawal(query, query.queryKey);
  const paused = query.fetchStatus === "paused";
  const kept = query.data !== undefined && (!failed || (failure.retryable && !withdraws(failure)));
  // A paused read starts by itself when a connection returns, so it offers no Try again.
  if (kept && paused) return { state: "ready", stale: "offline" };
  if (failed) {
    const notice = { error, busy, retry };
    return kept ? { state: "ready", stale: notice } : { state: "failed", failed: notice };
  }
  if (kept) return { state: "ready" };
  return { state: paused ? "offline" : "pending" };
}

/** A read a card explains, with the words that name it when another read in the card does not share its state. */
interface NamedRead {
  read: ReadState;
  failedText: string;
  deniedText?: string;
}

/**
 * What a card's reads that have nothing current to show say: loading, waiting for a connection, or
 * why they failed. Reads in the same state share one notice and one action; a refusal that is only
 * one read's names that read.
 */
function ReadNotices({ reads }: { reads: NamedRead[] }) {
  const t = useT(homeMessages);
  const tw = useT(workMessages);
  const connection = useConnectionState();
  const groups = new Map<string, { of: NamedRead[]; failed: Failed[] }>();
  for (const [i, named] of reads.entries()) {
    const { read } = named;
    const failure = read.state === "failed" ? read.failed : read.state === "ready" ? read.stale : undefined;
    if (read.state === "ready" && !failure) continue;
    let key: string = read.state;
    if (read.state === "ready") key = failure === "offline" ? "offline-stale" : "stale";
    else if (read.state === "failed") {
      const { kind } = readFailure(read.failed.error, connection);
      // Any other failure is told in the read's own words, so it is never shared.
      key = kind === "signed-out" || kind === "not-member" || kind === "denied" || kind === "unreadable" ? kind : `failed:${i}`;
    }
    const group = groups.get(key) ?? { of: [], failed: [] };
    group.of.push(named);
    if (failure && failure !== "offline") group.failed.push(failure);
    groups.set(key, group);
  }
  const textOf = (key: string, of: NamedRead[]): string => {
    const [first] = of;
    const shared = of.length === reads.length;
    if (key === "stale") return t("cardStale");
    if (key === "signed-out") return tw("signedOut");
    if (key === "not-member") return tw("notMember");
    if (key === "denied") return shared ? tw("noAccess") : (first?.deniedText ?? tw("noAccess"));
    if (key === "unreadable" && shared) return tw("unreadable");
    return first?.failedText ?? "";
  };
  return [...groups].map(([key, { of, failed }]) => {
    if (key === "pending") return <Skeleton key={key} lines={3} />;
    if (key === "offline" || key === "offline-stale")
      return (
        <p key={key} className="sub s13 home-line" role="status">
          {t(key === "offline" ? "cardOffline" : "cardOfflineStale")}
        </p>
      );
    // One Try again covers every read in the notice, after the longest wait the server asked for.
    const wait = (f: Failed) => readFailure(f.error, connection).retryAfterMs ?? 0;
    const longest = failed.reduce((a, b) => (wait(b) > wait(a) ? b : a));
    return (
      <div key={key} className="row wrap s13" role={key === "stale" ? "status" : "alert"}>
        <span className="grow">{textOf(key, of)}</span>
        {key === "signed-out" ? (
          <SignInAgain />
        ) : (
          <ReadRetry
            error={longest.error}
            onRetry={() => {
              for (const f of failed) f.retry();
            }}
            busy={failed.some((f) => f.busy)}
            className="btn btn-sm"
          />
        )}
      </div>
    );
  });
}

/** Says that a list was cut off, so what is missing from the card may still exist. */
function CappedNote() {
  const t = useT(homeMessages);
  return <p className="small muted home-line">{t("listCapped", { n: WORK_LIST_LIMIT })}</p>;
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
  /** The server holds more than the list read carries, so an empty card proves nothing. */
  approvalsMore: boolean;
  tasksMore: boolean;
  /** Undefined until both reads answered, and while either may be out of date or is cut off. */
  count?: number;
}

/**
 * Approvals and the person's own tasks, counted the way the Inbox's "Needs me" counts them.
 * Both are read again while Home is visible and when it is shown again, so an app resumed hours
 * later does not keep showing old work as current.
 */
export function useHomeWork(enabled: boolean): HomeWork {
  const approvalsQ = useApprovals(enabled, { live: true });
  const tasksQ = useNativeTasks(enabled, { live: true });
  const approvalsRead = useReadState(approvalsQ);
  const tasksRead = useReadState(tasksQ);
  const actionable = useActionableApprovals(approvalsQ.data);
  const split = splitInboxTasks(tasksQ.data ?? []);
  const approvals = approvalsRead.state === "ready" ? actionable : [];
  const tasks = tasksRead.state === "ready" ? { needsMe: split.needsMe, running: split.waiting } : { needsMe: [], running: [] };
  const sure = (r: ReadState) => r.state === "ready" && !r.stale;
  const approvalsMore = approvalsRead.state === "ready" && approvalsQ.more;
  const tasksMore = tasksRead.state === "ready" && tasksQ.more;
  const known = enabled && sure(approvalsRead) && sure(tasksRead) && !approvalsMore && !tasksMore;
  return {
    approvals,
    tasks,
    approvalsRead,
    tasksRead,
    approvalsMore,
    tasksMore,
    ...(known ? { count: approvals.length + tasks.needsMe.length } : {}),
  };
}

function NeedsYou({ work }: { work: HomeWork }) {
  const t = useT(homeMessages);
  const scope = useWorkScope();
  const { approvals, tasks, approvalsRead, tasksRead } = work;
  // One slow read never hides what the other already answered: its own notice holds its place.
  const loading = approvalsRead.state === "pending" && tasksRead.state === "pending";
  const answered = approvalsRead.state === "ready" && tasksRead.state === "ready";
  const more = work.approvalsMore || work.tasksMore;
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
              {/* The card already says it needs the person; only an unknown outcome adds something. */}
              {task.state === "needs_human" ? <Chip tone="warn">{t("task")}</Chip> : <StatusChip status={nativeCard(task).status} />}
              <span className="grow home-text">{task.subject}</span>
            </Row>
          ))}
        </Rows>
      )}
      {hidden > 0 && (
        <Link to="/inbox" className="small">
          {more ? t("moreInInboxSome") : t("moreInInbox", { n: hidden })}
        </Link>
      )}
      {/* Said only when both reads answered in full: one that failed or was cut off may hold something that waits. */}
      {total === 0 && answered && !more && <CardEmpty text={t("needsYouClear")} />}
      {more && <CappedNote />}
      <ReadNotices
        reads={[
          { read: approvalsRead, failedText: t("approvalsFailed"), deniedText: t("approvalsDenied") },
          { read: tasksRead, failedText: t("tasksFailed"), deniedText: t("tasksDenied") },
        ]}
      />
    </HomeCard>
  );
}

function RunningWork({ work }: { work: HomeWork }) {
  const t = useT(homeMessages);
  const { tasksRead, tasksMore } = work;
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
      {tasksRead.state === "ready" && running.length === 0 && !tasksMore && <CardEmpty text={t("runningEmpty")} />}
      {tasksMore && <CappedNote />}
      <ReadNotices reads={[{ read: tasksRead, failedText: t("tasksFailed") }]} />
    </HomeCard>
  );
}

function RecentConversations() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const sessions = useSessions(true, { rereadOnShow: true });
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
      <ReadNotices reads={[{ read, failedText: t("conversationsFailed") }]} />
    </HomeCard>
  );
}

/**
 * The person's team rooms with messages they have not read, from the same list the chat sidebar
 * reads. The list is read a page at a time: while more pages exist, the card never says that no
 * room has unread messages.
 */
function RoomActivity() {
  const t = useT(homeMessages);
  const index = useRoomIndex();
  const state = useReadState({ ...index.query, queryKey: index.queryKey });
  // A failed re-read leaves no rooms to show here, so it is told as a failure, never as "out of date",
  // and as offline while the next read waits for a connection: never as a list with no room in it.
  const stale = state.state === "ready" ? state.stale : undefined;
  const read: ReadState =
    stale && stale !== "offline"
      ? { state: "failed", failed: stale }
      : state.state === "ready" && !index.query.isSuccess
        ? { state: "offline" }
        : state;
  const rooms = index.entries.filter((e) => !e.dm);
  const unread = rooms.filter((r) => r.unread > 0);
  const more = !!index.query.hasNextPage;
  const hidden = unread.length - ROWS;
  return (
    <HomeCard
      title={t("rooms")}
      link={{ to: "/chat", label: t("allRooms") }}
      load={{ status: read.state === "pending" ? "pending" : "success" }}
    >
      {read.state === "ready" && (
        <>
          {unread.length > 0 && (
            <Rows>
              {unread.slice(0, ROWS).map((r) => (
                <Row key={r.id} to={r.href}>
                  <span aria-hidden="true">#</span>
                  <span className="grow home-text">{r.label}</span>
                  <Chip tone="neutral">{t("unread", { n: r.unread })}</Chip>
                </Row>
              ))}
            </Rows>
          )}
          {hidden > 0 && (
            <Link to="/chat" className="small">
              {t("moreRooms", { n: hidden })}
            </Link>
          )}
          {unread.length === 0 &&
            !more &&
            (rooms.length === 0 ? (
              <CardEmpty text={t("noRooms")} action={{ to: "/rooms/new", label: t("newRoom") }} />
            ) : (
              <CardEmpty text={t("roomsRead")} />
            ))}
          {more && <p className="small muted home-line">{t("roomsCapped")}</p>}
        </>
      )}
      <ReadNotices reads={[{ read, failedText: t("roomsFailed") }]} />
    </HomeCard>
  );
}

function SpendThisMonth() {
  const t = useT(homeMessages);
  const locale = useLocale();
  const summary = useUsageSummary({ kind: "this-month" }, { rereadOnShow: true });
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
      <ReadNotices reads={[{ read, failedText: t("spendFailed") }]} />
    </HomeCard>
  );
}

/** Which cards this sign-in may show, each by its own capability. */
export interface HomeSections {
  work: boolean;
  chat: boolean;
  rooms: boolean;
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
      {sections.rooms && <RoomActivity />}
      {sections.usage && <SpendThisMonth />}
    </div>
  );
}
