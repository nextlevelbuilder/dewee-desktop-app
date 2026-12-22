import { WORK_LIST_LIMIT } from "@dewee/core";
import { Button, Dialog, Segmented, Skeleton, StateNotice } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { ApprovalDialog } from "../../features/work/approval-dialog";
import { splitInboxTasks } from "../../features/work/board";
import { useActionableApprovals, useActionableCases } from "../../features/work/clock";
import {
  canQuery,
  useApprovals,
  useInteractionCases,
  useNativeTasks,
  useWorkScope,
  type WorkScope,
  workKeys,
} from "../../features/work/hooks";
import { type InteractionCase, isCaseListNotServed } from "../../features/work/interactions";
import { workMessages } from "../../features/work/messages";
import type { Approval } from "../../features/work/parse";
import { LoadError, WorkDemoBadge } from "../../features/work/parts";
import { openCaseId, reviewLinkScope, reviewLinkState } from "../../features/work/return-path";
import { useSamples } from "../../features/work/samples";
import { useWorkSignedOut, WorkSignedOut } from "../../features/work/signed-out";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { useRetryInPlace } from "../../shared/retry-action";
import { LOAD_TIMEOUT_MS } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import { ApprovalItem, DemoExtraItems, DemoResolved, TaskItem } from "./cards";
import { CaseDialog, CaseSection } from "./interaction-cases";
import { inboxMessages } from "./messages";
import { PrefsPanel } from "./prefs-panel";
import { RecentlyDecided } from "./recently-decided";
import { conversationReturnPath } from "./return-route";

type Tab = "needs-me" | "waiting" | "done";
/** A review's notices: the one for a list read that ran out of time, and the list's own. */
type RetriedOn = "wait" | "list";
const parseTab = (v: string | null): Tab => (v === "waiting" || v === "done" ? v : "needs-me");
/** Ids that tie each filter tab to the one panel it fills, which takes its name from the selected tab. */
const INBOX_PANEL_ID = "inbox-panel";
const inboxTabId = (tab: Tab) => `inbox-tab-${tab}`;
const loadSamples = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);
export type InboxSamples = typeof import("./demo");

export default function InboxScreen() {
  const t = useT(inboxMessages);
  const tw = useT(workMessages);
  const { demo } = useRuntime();
  const samples = useSamples("inbox", loadSamples);
  const approvalsOn = canQuery(useAvailability("approvals"));
  const tasksOn = canQuery(useAvailability("tasks"));
  // Read again while the Inbox is visible and when it becomes visible again, so the list and its
  // count follow the server: a withdrawn request leaves and a new one appears without a reload.
  const approvals = useApprovals(approvalsOn, { live: true });
  // Needs me lists and counts only the requests that can still be decided. A request that ran
  // out of time leaves the list, as the detail promises; a review link to it still opens it, from
  // the full list, to say it expired.
  const actionable = useActionableApprovals(approvals.data);
  const tasks = useNativeTasks(tasksOn);
  // What agents asked this person (interaction cases), read only from a server that serves the
  // Inbox's work routes: never from demo fixtures.
  const casesOn = useAvailability("inbox") === "live";
  const cases = useInteractionCases(casesOn);
  // A server without the case routes leaves the section out; it never hides what the others answered.
  const casesServed = casesOn && !(cases.isError && isCaseListNotServed(cases.error));
  const actionableCases = useActionableCases(cases.data);
  const [params, setParams] = useSearchParams();
  const tab = parseTab(params.get("tab"));
  const location = useLocation();
  const scope = useWorkScope();
  const signedIn = useSession((s) => s.user !== null);
  // A review link and its return path belong to the session that opened them: the
  // approval card and this screen stamp it into history state, which survives Back and
  // reloads. Nothing is read or removed before the signed-in identity is known.
  // - Stamped for this session: the review opens, a missing request is explained and the
  //   return path is offered.
  // - Stamped for another session: ignored and removed, so this session learns nothing
  //   about that request and gets no way into its room.
  // - Not stamped (typed, or returned to after sign-in): the review opens only if the
  //   request is in this session's own list; no explanation and no return path.
  const stamp = reviewLinkScope(location.state);
  const owned = signedIn && stamp === scope;
  const foreign = stamp !== undefined && stamp !== scope;
  const rawReview = params.get("review");
  const reviewId = signedIn && !foreign ? rawReview : null;
  const reviewKnown = rawReview !== null && approvals.isSuccess && !!approvals.data?.some((a) => a.id === rawReview);
  // The conversation whose approval card opened this review. Anything that is not a safe
  // conversation route falls back to the plain inbox.
  const from = owned ? conversationReturnPath(params.get("from")) : null;
  const backLink = from ? (
    <Link className="btn" to={from}>
      {t("backToConversation")}
    </Link>
  ) : undefined;
  const [picked, setPicked] = useState<{ scope: WorkScope; approval: Approval } | null>(null);
  // The snapshot belongs to the session it was taken in; a workspace or account switch drops it.
  const selected = picked?.scope === scope ? picked.approval : null;
  const [pickedCase, setPickedCase] = useState<{ scope: WorkScope; kase: InteractionCase } | null>(null);
  const selectedCase = pickedCase?.scope === scope ? pickedCase.kase : null;

  // A review opens only on a list read that finished after it was asked for. A cached list,
  // such as the one a Tasks board link arrives with, may still hold a request decided in the
  // meantime, which must be explained as no longer waiting rather than offered for approval.
  const qc = useQueryClient();
  const canRead = approvalsOn && signedIn;
  const reads = qc.getQueryState(workKeys.approvals(scope))?.dataUpdateCount ?? 0;
  // `retriedOn`: the notice a person's Try again for this review was pressed on, which keeps
  // showing what happens next; `shownError` is the failure that notice explained then.
  const [asked, setAsked] = useState<{
    id: string;
    reads: number;
    timedOut: boolean;
    retriedOn?: RetriedOn;
    shownError?: unknown;
  } | null>(null);
  // A Review click that found a list read already under way: that read was sent before the
  // click, so it cannot answer it and is restarted instead of joined.
  const restartFor = useRef<string | null>(null);
  const ask = useCallback(
    (id: string, restart: boolean, retriedOn?: RetriedOn, shownError?: unknown) => {
      const key = workKeys.approvals(scope);
      setAsked({ id, reads: qc.getQueryState(key)?.dataUpdateCount ?? 0, timedOut: false, retriedOn, shownError });
      // A restart drops the read under way first: a refetch alone would join it while the list
      // has no data yet. The cancel takes effect at once, so the refetch below sends a new read.
      if (restart) void qc.cancelQueries({ queryKey: key, exact: true });
      const refetch = () => qc.refetchQueries({ queryKey: key, exact: true }, { cancelRefetch: false });
      // A person's Try again on this review asks for a fresh answer; opening it does not.
      void (retriedOn === undefined ? refetch() : refetchPressed({ queryKey: key, refetch }));
    },
    [qc, scope],
  );
  useEffect(() => {
    // Each opening asks again: a read for an earlier opening of the same request does not count.
    if (!reviewId || !canRead) {
      setAsked(null);
      return;
    }
    const restart = restartFor.current === reviewId;
    restartFor.current = null;
    // Otherwise a read already under way started for this opening, such as the one a link
    // starts on arrival or a StrictMode re-run of this effect, and is joined rather than restarted.
    ask(reviewId, restart);
  }, [reviewId, canRead, ask]);
  const timedOut = reviewId !== null && asked?.id === reviewId && asked.timedOut;
  // The opening a fresh read has answered. The list is read again while the Inbox is open, and
  // such a later read neither reopens the wait nor closes what the answer opened or explained.
  const answered = useRef<typeof asked>(null);
  const isAnswered = asked !== null && answered.current === asked;
  const freshReview =
    reviewId !== null &&
    asked?.id === reviewId &&
    !asked.timedOut &&
    (isAnswered || (approvals.isSuccess && !approvals.isFetching && reads > asked.reads))
      ? reviewId
      : null;
  useEffect(() => {
    if (freshReview !== null && asked?.id === freshReview) answered.current = asked;
  }, [freshReview, asked]);
  // While that read runs, or waits for the connection, say so rather than showing nothing.
  // Once the review shows, a later refetch is the dialog's business, not a wait.
  const reviewRead =
    reviewId !== null && selected === null && freshReview === null && !timedOut && approvalsOn ? approvals.fetchStatus : "idle";
  // A read that never answers ends the wait like any stuck load. Waiting offline has its own
  // honest wording and no limit. A late answer no longer opens the review.
  useEffect(() => {
    if (reviewRead !== "fetching" || !reviewId) return;
    const timer = setTimeout(() => setAsked((a) => (a?.id === reviewId ? { ...a, timedOut: true } : a)), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [reviewRead, reviewId]);
  // Trying again sends a new read rather than joining the one that never answered. `on` is the
  // notice it was pressed on, if any.
  const retryReview = useCallback(
    (on?: RetriedOn, shownError?: unknown) => {
      if (reviewId && canRead) ask(reviewId, true, on, shownError);
    },
    [reviewId, canRead, ask],
  );
  const retriedOn = reviewId !== null && asked?.id === reviewId ? asked.retriedOn : undefined;
  // While a new read asked for from the wait notice runs, that notice stays in place with its
  // button busy, so focus stays on it. It is ready again when the read fails or its wait runs out.
  const reviewRetrying = reviewRead === "fetching" && retriedOn === "wait";
  // A person's Try again keeps each list's notice (and the focused button) in place while it
  // runs, instead of a skeleton replacing it. After a review wait ran out, the approvals
  // list's Try again also starts a new read for that review.
  const approvalsShown = useRetryInPlace({ ...approvals, refetch: timedOut ? () => retryReview("list") : approvals.refetch });
  const tasksShown = useRetryInPlace(tasks);

  // Deep link and Back: `?review=<id>` reopens the trusted detail once the list is read.
  // The selected approval is a snapshot, so the dialog keeps its outcome after a refetch drops it.
  useEffect(() => {
    const found = freshReview ? approvals.data?.find((a) => a.id === freshReview) : undefined;
    if (found) setPicked({ scope, approval: found });
  }, [freshReview, approvals.data, scope]);

  // Remove what this session may not use, once its identity and list are known, and never
  // while the dialog shows a request.
  const dropFrom = signedIn && !owned && params.has("from");
  const dropReview = signedIn && !owned && rawReview !== null && (foreign || (approvals.isSuccess && !reviewKnown));
  useEffect(() => {
    if (selected || (!dropFrom && !dropReview)) return;
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (dropFrom) next.delete("from");
        if (dropReview) next.delete("review");
        return next;
      },
      { replace: true, state: location.state },
    );
  }, [selected, dropFrom, dropReview, setParams, location.state]);

  // Every change this screen makes stamps the entry for the current session. A return path
  // or an unconfirmed review it did not own is dropped first, so stamping cannot adopt it.
  const setParam = useCallback(
    (key: string, value: string | null) =>
      setParams(
        (p) => {
          const next = new URLSearchParams(p);
          if (!owned) next.delete("from");
          // A review still waiting to open belongs to the view it was asked from: moving on drops
          // it, so it never opens by itself on another tab once the connection is back. An open
          // review is modal, so nothing else changes while it shows.
          if (key !== "review") next.delete("review");
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: key === "review" && value === null, state: signedIn ? reviewLinkState(scope) : location.state },
      ),
    [setParams, owned, signedIn, scope, location.state],
  );
  const closeReview = useCallback(() => {
    setPicked(null);
    setParam("review", null);
  }, [setParam]);
  // An open request is noted on this history entry, not in the address, so following its trace
  // and going Back returns to it. The entry is replaced: opening a request adds no Back step.
  const noteCase = (id?: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (!owned) next.delete("from");
        next.delete("review");
        return next;
      },
      { replace: true, state: signedIn ? { ...reviewLinkState(scope), ...(id ? { openCase: id } : {}) } : location.state },
    );
  const openCase = (kase: InteractionCase) => {
    setPickedCase({ scope, kase });
    noteCase(kase.id);
  };
  const closeCase = () => {
    setPickedCase(null);
    noteCase();
  };
  // Only on arrival, only a request in this session's list, and only while this entry still names
  // it: once the person moved to another tab or a review, a late list opens nothing over it, nor over
  // another dialog (the command palette) opened meanwhile. A cached list may still hold a request decided meanwhile; its own read then says so.
  const arrivedCase = useRef(openCaseId(location.state));
  useEffect(() => {
    const id = arrivedCase.current;
    if (id === undefined) return;
    if (openCaseId(location.state) !== id) {
      arrivedCase.current = undefined;
      return;
    }
    if (!signedIn || !cases.isSuccess) return;
    arrivedCase.current = undefined;
    const kase = owned ? actionableCases.find((c) => c.id === id) : undefined;
    if (kase && !document.querySelector('[role="dialog"][aria-modal="true"]')) setPickedCase({ scope, kase });
  }, [signedIn, owned, scope, location.state, cases.isSuccess, actionableCases]);
  const openReview = (id: string) => {
    // Clicking again while that review waits adds no history entry, so one Back leaves it;
    // after the wait ran out, it tries again.
    if (reviewId === id) {
      if (timedOut) retryReview();
      return;
    }
    restartFor.current = qc.getQueryState(workKeys.approvals(scope))?.fetchStatus === "fetching" ? id : null;
    setParam("review", id);
  };

  // A request this session opened that is no longer in the list gets an explanation, not silence.
  const missing = owned && !!reviewId && !selected && freshReview === reviewId && !reviewKnown;
  // Nothing is read without a signed-in identity: where the screen would wait for data,
  // say so instead of loading forever.
  const signedOut = useWorkSignedOut();
  if (signedOut && (approvalsOn || tasksOn || casesOn)) return <WorkSignedOut />;

  const split = splitInboxTasks(tasks.data ?? []);
  const extra = samples?.DEMO_NEEDS_ME_EXTRA ?? 0;
  const openCases = casesServed && cases.isSuccess ? actionableCases.length : 0;
  const needsCount = actionable.length + split.needsMe.length + openCases + extra;
  // A disabled query reports pending, so each source counts as loading only when it is on.
  // A source whose failure is held on screen during a retry is failed, not loading.
  const approvalsLoading = approvalsOn && approvals.isPending && !approvalsShown.failed;
  const listFailed = approvalsOn && approvalsShown.failed;
  const tasksLoading = tasksOn && tasks.isPending && !tasksShown.failed;
  const tasksFailed = tasksOn && tasksShown.failed;
  const casesUnknown = casesServed && !cases.isSuccess;
  const anyOn = approvalsOn || tasksOn || casesOn;
  // The count is a claim about every enabled source; make it only when all of them answered.
  const known = anyOn && !approvalsLoading && !tasksLoading && !listFailed && !tasksFailed && !casesUnknown;
  // The wait notice explains a review whose list read ran out of time, a new read asked for
  // from it, and that read's failure. Otherwise one notice per failure: on the Needs me tab
  // the list's own notice explains a failed read.
  const waitFailed = retriedOn === "wait" && listFailed && selected === null;
  const showWait = (timedOut || reviewRetrying || waitFailed) && !(tab === "needs-me" && listFailed && !waitFailed);
  const waitError = waitFailed ? approvalsShown.error : reviewRetrying ? asked?.shownError : undefined;
  const [headKey, emKey] = !known
    ? (["headUnknown", "emUnknown"] as const)
    : needsCount === 0
      ? (["headZero", "emZero"] as const)
      : needsCount === 1
        ? (["headOne", "emOne"] as const)
        : (["headOther", "emOther"] as const);
  const waitingKnown = tasksOn && tasks.isSuccess;
  const tabLabel = {
    "needs-me": known ? t("needsMe", { n: needsCount }) : t("needsMeNoCount"),
    waiting: waitingKnown ? t("waiting", { n: split.waiting.length }) : t("waitingNoCount"),
    done: t("done"),
  };

  return (
    <main className="main" style={{ display: "flex", flexWrap: "wrap", alignItems: "stretch" }}>
      <section
        aria-labelledby="inbox-title"
        style={{
          flex: "999 1 560px",
          minWidth: 0,
          padding: "28px clamp(16px, 4vw, 36px)",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="grow">
            <div className="row">
              <div className="eyebrow">{t("eyebrow")}</div>
              {demo && <WorkDemoBadge />}
              {backLink && !reviewId && <span style={{ marginLeft: "auto" }}>{backLink}</span>}
            </div>
            <h1 id="inbox-title" className="h1" style={{ marginTop: 6 }}>
              {t(headKey, { n: needsCount })} <span className="em">{t(emKey)}</span>
            </h1>
          </div>
          <Segmented<Tab>
            kind="tabs"
            label={t("tabs")}
            value={tab}
            tabId={inboxTabId}
            controls={INBOX_PANEL_ID}
            onChange={(v) => setParam("tab", v === "needs-me" ? null : v)}
            options={(["needs-me", "waiting", "done"] as const).map((value) => ({ value, label: tabLabel[value] }))}
          />
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        <p className="sub" style={{ margin: "-4px 0 0" }}>
          {t("note")}
        </p>
        {(approvals.more || tasks.more) && (
          <p className="small muted" style={{ margin: 0 }}>
            {tw("listCapped", { n: WORK_LIST_LIMIT })}
          </p>
        )}
        {/* Always mounted, so screen readers announce the line when it appears; out of the flow while empty.
            While a person's Try again runs, its busy button says so instead. */}
        <p
          role="status"
          aria-live="polite"
          className={reviewRead === "idle" || reviewRetrying ? "sr" : "small muted"}
          style={{ margin: 0 }}
        >
          {reviewRead === "idle" || reviewRetrying ? "" : tw(reviewRead === "paused" ? "recheckOffline" : "checking")}
        </p>
        {showWait && (
          <LoadError
            error={waitError}
            onRetry={() => retryReview("wait", waitError)}
            busy={reviewRetrying}
            next={waitFailed ? <ChatLink /> : undefined}
          />
        )}
        <div role="tabpanel" id={INBOX_PANEL_ID} aria-labelledby={inboxTabId(tab)} className="col" style={{ gap: 12 }}>
          {tab === "needs-me" && (
            <>
              {!anyOn && (
                <StateNotice
                  title={t("offTitle")}
                  body={t("offBody")}
                  action={
                    <Link className="btn" to="/chat">
                      {t("openChat")}
                    </Link>
                  }
                />
              )}
              {anyOn && !approvalsOn && <p className="small muted">{t("approvalsOff")}</p>}
              {anyOn && !tasksOn && <p className="small muted">{t("tasksOff")}</p>}
              {approvalsLoading && !timedOut && !reviewRetrying ? (
                <Skeleton lines={3} />
              ) : listFailed && !waitFailed ? (
                <LoadError
                  error={approvalsShown.error}
                  onRetry={approvalsShown.retry}
                  // A retry for a review that never answers ends when the wait runs out again.
                  busy={approvalsShown.busy && !timedOut}
                  next={<ChatLink />}
                />
              ) : (
                actionable.map((a) => <ApprovalItem key={a.id} approval={a} onReview={() => openReview(a.id)} />)
              )}
              {casesServed && <CaseSection cases={cases} items={actionableCases} onOpen={openCase} />}
              {tasksLoading ? (
                <Skeleton lines={2} />
              ) : tasksFailed ? (
                <LoadError error={tasksShown.error} onRetry={tasksShown.retry} busy={tasksShown.busy} next={<ChatLink />} />
              ) : (
                split.needsMe.map((task) => <TaskItem key={task.id} task={task} />)
              )}
              {samples && <DemoExtraItems samples={samples} />}
              {known && needsCount === 0 && (
                <StateNotice
                  tone="ok"
                  title={t("emptyTitle")}
                  body={t("emptyBody")}
                  action={
                    <Link className="btn" to="/tasks">
                      {t("emptyAction")}
                    </Link>
                  }
                />
              )}
              {samples && <DemoResolved samples={samples} />}
            </>
          )}
          {tab !== "needs-me" && (
            <TaskTab
              tab={tab}
              tasks={tab === "waiting" ? split.waiting : split.done}
              query={tasks}
              shown={tasksShown}
              on={tasksOn}
              samples={samples}
            />
          )}
          {/* The person's own requests that someone decided, or that ran out of time. */}
          {tab === "waiting" && <RecentlyDecided />}
        </div>
      </section>
      <PrefsPanel quiet={samples?.DEMO_QUIET_HOURS} />
      <ApprovalDialog approval={selected} onClose={closeReview} returnAction={backLink} />
      <CaseDialog opened={selectedCase} onClose={closeCase} />
      <Dialog open={missing} onClose={closeReview} title={t("reviewMissingTitle")}>
        <div className="col" style={{ gap: 12, padding: 20 }}>
          <StateNotice title={t("reviewMissingTitle")} body={t("reviewMissingBody")} />
          <div className="row">
            <Button onClick={closeReview}>{t("close")}</Button>
            {backLink}
          </div>
        </div>
      </Dialog>
    </main>
  );
}

/** Where to go when a retry cannot help: agents still reach people in rooms. */
function ChatLink() {
  const t = useT(inboxMessages);
  return (
    <Link className="btn" to="/chat">
      {t("openChat")}
    </Link>
  );
}

function TaskTab({
  tab,
  tasks,
  query,
  shown,
  on,
  samples,
}: {
  tab: "waiting" | "done";
  tasks: ReturnType<typeof splitInboxTasks>["done"];
  query: ReturnType<typeof useNativeTasks>;
  /** The tasks read's failure, held in place while a person's Try again runs. */
  shown: ReturnType<typeof useRetryInPlace>;
  on: boolean;
  samples: InboxSamples | null;
}) {
  const t = useT(inboxMessages);
  if (!on) return <p className="small muted">{t("tasksOff")}</p>;
  if (shown.failed) return <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} next={<ChatLink />} />;
  if (query.isPending) return <Skeleton lines={3} />;
  return (
    <>
      {tasks.length === 0 && <p className="s13 muted">{tab === "waiting" ? t("waitingEmpty") : t("doneEmpty")}</p>}
      {tasks.map((task) => (
        <TaskItem key={task.id} task={task} />
      ))}
      {tab === "done" && samples && <DemoResolved samples={samples} />}
    </>
  );
}
