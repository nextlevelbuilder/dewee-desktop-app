import { TEAM_REVIEW_TEXT_MAX, type TeamReviewKind } from "@dewee/core";
import { Button, Chip, Dialog } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import { teamCard } from "../../features/work/board";
import { useLastReview, usePendingReview, useReviewTeamTask, useTeamTask } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { TeamTask } from "../../features/work/parse-team";
import { GuardedButton, SignInAgain, StatusChip } from "../../features/work/parts";
import { Recheck } from "../../features/work/recheck";
import type { ReviewOutcome } from "../../features/work/review-outcome";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

/**
 * Named confirmation for approving or rejecting a team task in review. Not optimistic: shows
 * pending until the server answers. An unknown outcome re-reads the task, and only a task still in
 * review can be decided again, as a new decision. `onClose` must be stable so the dialog keeps focus.
 */
export function ReviewDialog({
  task,
  decision,
  onClose,
  returnFocus,
}: {
  task: TeamTask;
  decision: TeamReviewKind | null;
  onClose: () => void;
  /** Where focus goes once closed, when the button that opened it is gone; null for that button. */
  returnFocus?: () => HTMLElement | null;
}) {
  return (
    decision && <ReviewFlow key={`${task.id}:${decision}`} task={task} decision={decision} onClose={onClose} returnFocus={returnFocus} />
  );
}

function ReviewFlow({
  task,
  decision,
  onClose,
  returnFocus,
}: {
  task: TeamTask;
  decision: TeamReviewKind;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null;
}) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const review = useReviewTeamTask();
  // A decision sent from an earlier, closed dialog may still be in flight for this task.
  const pending = usePendingReview(task.id);
  const busy = pending !== undefined || review.isPending;
  const last = useLastReview(task.id);
  const [dismissedAt, setDismissedAt] = useState(-1);
  const settled = last && last.at > dismissedAt ? last : undefined;
  // The answer this dialog opened with, from an earlier opening: its re-check is read again now.
  const [openedWith] = useState(() => last?.at);
  const [text, setText] = useState("");
  const textId = useId();
  const hintId = useId();
  // Guards a second click landing before the pending state renders.
  const sending = useRef(false);
  const trimmed = text.trim();
  // The server counts characters once trimmed, as code points.
  const tooLong = [...trimmed].length > TEAM_REVIEW_TEXT_MAX;
  const inReview = task.status === "in_review";
  const send = () => {
    if (sending.current || busy || tooLong || !inReview) return;
    sending.current = true;
    review.mutate({ teamId: task.teamId, taskId: task.id, decision, ...(trimmed ? { text: trimmed } : {}) });
  };
  const decideAgain = () => {
    if (settled) {
      setDismissedAt(settled.at);
      // The text of an answer from an earlier opening is brought back, so it can be changed.
      if (!text && settled.variables.decision === decision) setText(settled.variables.text ?? "");
    }
    sending.current = false;
    review.reset();
  };
  // A decision sent from the other dialog is shown under its own name, not under this one's.
  const shown = busy ? (pending?.decision ?? decision) : (settled?.variables.decision ?? decision);
  const approve = shown === "approve";
  const title = t(approve ? "approveTitle" : "rejectTitle");

  return (
    <Dialog open onClose={onClose} returnFocus={returnFocus} title={title}>
      <div className="col" style={{ gap: 14, padding: 20 }}>
        <h2 className="h2" style={{ margin: 0 }}>
          {title}
        </h2>
        <p className="s13 sub" style={{ margin: 0, overflowWrap: "anywhere" }}>
          {t(approve ? "approveBody" : "rejectBody", { task: task.subject })}
        </p>
        {busy ? (
          <div role="status" aria-busy="true" className="col" style={{ gap: 10 }}>
            <span>
              <Chip tone="warn">{t("stopPending")}</Chip>
            </span>
            <div className="row">
              <Button onClick={onClose}>{t("close")}</Button>
            </div>
          </div>
        ) : settled ? (
          <ReviewResult
            task={task}
            sent={settled.variables.decision}
            outcome={settled.outcome}
            recheckNow={settled.at === openedWith}
            onClose={onClose}
            onDecideAgain={decideAgain}
          />
        ) : !inReview ? (
          // It left review while this confirmation was open, so there is nothing to decide.
          <div role="status" className="col" style={{ gap: 10 }}>
            <p className="s13" style={{ margin: 0 }}>
              <StatusChip status={teamCard(task).status} /> {t("review.closed")}
            </p>
            <div className="row">
              <Button onClick={onClose}>{t("close")}</Button>
            </div>
          </div>
        ) : (
          <>
            <label className="field" htmlFor={textId}>
              {t(approve ? "approveComment" : "rejectReason")}
              <textarea
                id={textId}
                className="input"
                rows={3}
                value={text}
                aria-invalid={tooLong || undefined}
                aria-describedby={tooLong ? hintId : undefined}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            {tooLong && (
              <span id={hintId} className="small muted" role="status">
                {tw("reasonTooLong", { max: TEAM_REVIEW_TEXT_MAX })}
              </span>
            )}
            <div className="row wrap">
              <Button onClick={onClose}>{t("keepInReview")}</Button>
              <GuardedButton variant={approve ? "primary" : "danger"} blocked={tooLong} describedBy={hintId} onClick={send}>
                {t(approve ? "approveTask" : "rejectTask")}
              </GuardedButton>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** Compile-time check that every outcome has its own branch; none falls back to another's words. */
function unhandledOutcome(outcome: never): never {
  throw new Error(`Unhandled review outcome: ${JSON.stringify(outcome)}`);
}

function ReviewResult({
  task,
  sent,
  outcome,
  recheckNow,
  onClose,
  onDecideAgain,
}: {
  task: TeamTask;
  /** The decision the answer is about, which may be from an earlier opening. */
  sent: TeamReviewKind;
  outcome: ReviewOutcome;
  recheckNow: boolean;
  onClose: () => void;
  onDecideAgain: () => void;
}) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const check = useTeamTask(task.teamId, task.id, false);
  const current = check.data ?? task;
  const unknown = outcome.kind === "unknown";
  const { refetch } = check;
  useEffect(() => {
    if (recheckNow && unknown) void refetch({ cancelRefetch: false });
  }, [recheckNow, unknown, refetch]);
  // A paused decision was never sent. An unknown one may be decided again only once a re-check
  // shows the task still in review. Refused text can be changed and sent as a new decision.
  const canDecideAgain =
    outcome.kind === "paused" ||
    (outcome.kind === "refused" && outcome.reason === "invalid" && current.status === "in_review") ||
    (unknown && check.fetchStatus === "idle" && !check.isError && current.status === "in_review");
  const statusOf = (now: TeamTask) => tw(`status.${teamCard(now).status}`);
  return (
    <div role="status" className="col" style={{ gap: 10 }}>
      <p className="s13" style={{ margin: 0 }}>
        {outcome.kind === "unknown" ? (
          <>
            <StatusChip status="outcome-unknown" /> <Recheck query={check}>{t("review.unknown", { status: statusOf(current) })}</Recheck>
          </>
        ) : outcome.kind === "confirmed" ? (
          <>
            <StatusChip status={teamCard(outcome.task ?? current).status} /> {t(sent === "approve" ? "review.approved" : "review.rejected")}
          </>
        ) : outcome.kind === "closed" ? (
          <>
            <StatusChip status={teamCard(outcome.task ?? current).status} />{" "}
            {t(
              outcome.reason === "no-retries"
                ? "review.closedNoRetries"
                : outcome.reason === "changed"
                  ? "review.closedChanged"
                  : "review.closed",
            )}{" "}
            {t("review.nowShows", { status: statusOf(outcome.task ?? current) })}
          </>
        ) : outcome.kind === "refused" ? (
          <>
            <Chip tone="bad">{tw("status.blocked")}</Chip> {t("review.refused")} {t(`reviewRefusedWhy.${outcome.reason}`)}
          </>
        ) : outcome.kind === "not-sent" ? (
          <>
            <Chip tone="neutral">{tw("status.not-sent")}</Chip> {t("review.not-sent")}
          </>
        ) : outcome.kind === "signed-out" ? (
          <>
            <Chip tone="warn">{tw("status.signed-out")}</Chip> {t("review.signed-out")}
          </>
        ) : outcome.kind === "paused" ? (
          <>
            <Chip tone="warn">{tw("status.paused")}</Chip> {t("review.paused")}
          </>
        ) : outcome.kind === "stale" ? (
          <>
            <Chip tone="neutral">{tw("status.stale")}</Chip> {t("stop.stale")}
          </>
        ) : (
          unhandledOutcome(outcome)
        )}
      </p>
      <div className="row wrap">
        <Button onClick={onClose}>{t("close")}</Button>
        {canDecideAgain && <Button onClick={onDecideAgain}>{t("reviewAgain")}</Button>}
        {outcome.kind === "signed-out" && <SignInAgain />}
      </div>
    </div>
  );
}
