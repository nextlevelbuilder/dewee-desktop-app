import { Button, Chip, Dialog } from "@dewee/ui";
import { useRef, useState } from "react";
import { nativeCard } from "../../features/work/board";
import { type StopOutcome, useLastStop, useNativeTask, usePendingStops, useStopTask } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { NativeTask } from "../../features/work/parse";
import { StatusChip } from "../../features/work/parts";
import { Recheck } from "../../features/work/recheck";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

/** Sent as the stop reason. Fixed, not localized, so audit records read the same in every UI language. */
export const STOP_REASON = "Cancelled from the Dewee client task view";

/**
 * Named confirmation for stopping a task. Not optimistic: shows pending until the
 * server answers; an unknown outcome is re-checked by refetching, never resent.
 * `onClose` must be stable so the dialog keeps focus.
 */
export function StopDialog({ task, open, onClose }: { task: NativeTask; open: boolean; onClose: () => void }) {
  const t = useT(mcpTaskMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("stopTitle")}>
      {open && <StopFlow task={task} onClose={onClose} />}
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
  // Guards a second click landing before the pending state renders.
  const sending = useRef(false);
  const send = () => {
    if (sending.current || stop.isPending || pendingElsewhere) return;
    sending.current = true;
    stop.mutate({ taskId: task.id, reason: STOP_REASON });
  };
  const tryAgain = () => {
    if (settled) setDismissedAt(settled.at);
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
        <StopResult task={task} outcome={settled.outcome} onClose={onClose} onTryAgain={tryAgain} />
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

function StopResult({
  task,
  outcome,
  onClose,
  onTryAgain,
}: {
  task: NativeTask;
  outcome: StopOutcome;
  onClose: () => void;
  onTryAgain: () => void;
}) {
  const t = useT(mcpTaskMessages);
  const tw = useT(workMessages);
  const check = useNativeTask(task.id, false);
  const current = check.data ?? task;
  const unknown = outcome.kind === "unknown" || outcome.kind === "prior-unknown";
  // Any answer other than stopped or finished leaves a still-running task cancellable once re-checked.
  const stillRunning =
    outcome.kind !== "confirmed" &&
    outcome.kind !== "finished" &&
    check.fetchStatus === "idle" &&
    !check.isError &&
    current.state === "running";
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
        ) : (
          <>
            <Chip tone={outcome.kind === "refused" ? "bad" : "neutral"}>
              {outcome.kind === "refused" ? tw("status.blocked") : tw("status.stale")}
            </Chip>{" "}
            {t(`stop.${outcome.kind}`)}
          </>
        )}
      </p>
      <div className="row">
        <Button onClick={onClose}>{t("close")}</Button>
        {stillRunning && <Button onClick={onTryAgain}>{t("stopAgain")}</Button>}
      </div>
    </div>
  );
}
