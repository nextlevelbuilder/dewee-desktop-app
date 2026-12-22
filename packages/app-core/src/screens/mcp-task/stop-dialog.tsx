import { Button, Chip, Dialog } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { nativeCard } from "../../features/work/board";
import { decisionKey, type StopOutcome, useLastStop, useNativeTask, usePendingStops, useStopTask } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { NativeTask } from "../../features/work/parse";
import { SignInAgain, StatusChip } from "../../features/work/parts";
import { Recheck } from "../../features/work/recheck";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

/**
 * Named confirmation for stopping a task. Not optimistic: shows pending until the
 * server answers; an unknown outcome is re-checked by refetching, never resent by itself.
 * When the re-check shows the task still running, the person may cancel again, which sends
 * the same request key, so Dewee takes the cancel once.
 * One opening belongs to one task: the flow is keyed by it, so nothing carries over to
 * another task. `onClose` must be stable so the dialog keeps focus.
 */
export function StopDialog({ task, open, onClose }: { task: NativeTask; open: boolean; onClose: () => void }) {
  const t = useT(mcpTaskMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("stopTitle")}>
      {open && <StopFlow key={task.id} task={task} onClose={onClose} />}
    </Dialog>
  );
}

function StopFlow({ task, onClose }: { task: NativeTask; onClose: () => void }) {
  const t = useT(mcpTaskMessages);
  const stop = useStopTask();
  // A cancel sent from an earlier, closed dialog may still be in flight for this task.
  const pendingIds = usePendingStops();
  const pendingElsewhere = !stop.isPending && pendingIds.has(task.id);
  const last = useLastStop(task.id);
  const [dismissedAt, setDismissedAt] = useState(-1);
  const settled = last && last.at > dismissedAt ? last : undefined;
  // The answer this dialog opened with, from an earlier opening: its re-check is read again now.
  const [openedWith] = useState(() => last?.at);
  // Guards a second click landing before the pending state renders.
  const sending = useRef(false);
  // The key of a cancel Dewee never confirmed, sent again by the next confirmed one.
  const unconfirmedKey = useRef<string | undefined>(undefined);
  const send = () => {
    if (sending.current || stop.isPending || pendingElsewhere) return;
    sending.current = true;
    stop.mutate({ taskId: task.id, idempotencyKey: unconfirmedKey.current ?? decisionKey() });
  };
  const tryAgain = () => {
    if (settled) {
      setDismissedAt(settled.at);
      if (isUnknown(settled.outcome)) unconfirmedKey.current = settled.variables.idempotencyKey;
    }
    sending.current = false;
    stop.reset();
  };

  return (
    <div className="col" style={{ gap: 14, padding: 20 }}>
      <h2 className="h2" style={{ margin: 0 }}>
        {t("stopTitle")}
      </h2>
      <p className="s13 sub" style={{ margin: 0 }}>
        {t("stopBody", { task: task.subject })}
      </p>
      {stop.isPending || pendingElsewhere ? (
        <div role="status" aria-busy="true" className="col" style={{ gap: 10 }}>
          <span>
            <Chip tone="warn">{t("stopPending")}</Chip>
          </span>
          {pendingElsewhere && <span className="s13 sub">{t("stopElsewhere")}</span>}
          <div className="row">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </div>
      ) : settled ? (
        <StopResult task={task} outcome={settled.outcome} recheckNow={settled.at === openedWith} onClose={onClose} onTryAgain={tryAgain} />
      ) : (
        <div className="row wrap">
          <Button onClick={onClose}>{t("keepRunning")}</Button>
          <Button variant="danger" onClick={send}>
            {t("stopConfirm")}
          </Button>
        </div>
      )}
    </div>
  );
}

const isUnknown = (outcome: StopOutcome) => outcome.kind === "unknown" || outcome.kind === "prior-unknown";

/** Compile-time check that every stop outcome has its own branch; none falls back to another's words. */
function unhandledOutcome(outcome: never): never {
  throw new Error(`Unhandled stop outcome: ${JSON.stringify(outcome)}`);
}

function StopResult({
  task,
  outcome,
  recheckNow,
  onClose,
  onTryAgain,
}: {
  task: NativeTask;
  outcome: StopOutcome;
  /** The answer is from an earlier opening, so its re-check is read again on showing. */
  recheckNow: boolean;
  onClose: () => void;
  onTryAgain: () => void;
}) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const check = useNativeTask(task.id, false);
  const current = check.data ?? task;
  const unknown = isUnknown(outcome);
  // A reopened unknown outcome shows the task as it is now, not as an earlier re-check found
  // it. Trying again waits for this read, like any re-check.
  const { refetch } = check;
  useEffect(() => {
    if (recheckNow && unknown) void refetch({ cancelRefetch: false });
  }, [recheckNow, unknown, refetch]);
  // A paused stop was never sent, so it may be tried again. An unknown outcome may be
  // tried again only once a re-check shows the task still running. A refusal is final:
  // trying again would only be refused again.
  const canTryAgain =
    outcome.kind === "paused" || (unknown && check.fetchStatus === "idle" && !check.isError && current.state === "running");
  return (
    <div role="status" className="col" style={{ gap: 10 }}>
      <p className="s13" style={{ margin: 0 }}>
        {unknown ? (
          <>
            <StatusChip status="outcome-unknown" />{" "}
            <Recheck query={check}>{t("stop.unknown", { status: tw(`status.${nativeCard(current).status}`) })}</Recheck>
          </>
        ) : outcome.kind === "confirmed" ? (
          <>
            <Chip tone="ok">{tw("status.stopped")}</Chip> {t("stop.confirmed")}
          </>
        ) : outcome.kind === "finished" ? (
          <>
            <Chip tone={outcome.state === "failed" ? "bad" : "ok"}>{tw(`status.${outcome.state}`)}</Chip> {t("stop.finished")}
          </>
        ) : outcome.kind === "refused" ? (
          <>
            <Chip tone="bad">{tw("status.blocked")}</Chip> {t("stop.refused")} {t(`refusedWhy.${outcome.reason}`)}
          </>
        ) : outcome.kind === "not-sent" ? (
          <>
            <Chip tone="neutral">{tw("status.not-sent")}</Chip> {t("stop.not-sent")}
          </>
        ) : outcome.kind === "signed-out" ? (
          <>
            <Chip tone="warn">{tw("status.signed-out")}</Chip> {t("stop.signed-out")}
          </>
        ) : outcome.kind === "paused" ? (
          <>
            <Chip tone="warn">{tw("status.paused")}</Chip> {t("stop.paused")}
          </>
        ) : outcome.kind === "stale" ? (
          <>
            <Chip tone="neutral">{tw("status.stale")}</Chip> {t("stop.stale")}
          </>
        ) : (
          unhandledOutcome(outcome)
        )}
      </p>
      <div className="row">
        <Button onClick={onClose}>{t("close")}</Button>
        {canTryAgain && <Button onClick={onTryAgain}>{t("stopAgain")}</Button>}
        {outcome.kind === "signed-out" && <SignInAgain />}
      </div>
    </div>
  );
}
