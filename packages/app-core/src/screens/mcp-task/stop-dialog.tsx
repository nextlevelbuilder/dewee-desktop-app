import { Button, Chip, Dialog } from "@dewee/ui";
import { nativeCard } from "../../features/work/board";
import { useNativeTask, usePendingStops, useStopTask } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import type { NativeTask } from "../../features/work/parse";
import { StatusChip } from "../../features/work/parts";
import { useT } from "../../runtime";
import { mcpTaskMessages } from "./messages";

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
  const tw = useT(workMessages);
  const stop = useStopTask();
  const check = useNativeTask(task.id, false);
  const current = check.data ?? task;
  const outcome = stop.data;
  // A cancel sent from an earlier, closed dialog is still in flight for this task.
  const pendingElsewhere = usePendingStops().has(task.id);
  const status = tw(`status.${nativeCard(current).status}`);
  return (
    <div className="col" style={{ gap: 14, padding: 20 }}>
      <h2 className="h2" style={{ margin: 0 }}>
        {t("stopTitle")}
      </h2>
      <p className="s13 sub" style={{ margin: 0 }}>
        {t("stopBody", { task: task.subject })}
      </p>
      {outcome ? (
        <div role="status" className="col" style={{ gap: 10 }}>
          {outcome.kind === "unknown" || outcome.kind === "prior-unknown" ? (
            <p className="s13" style={{ margin: 0 }}>
              <StatusChip status="outcome-unknown" />{" "}
              {check.isFetching ? (
                tw("checking")
              ) : check.isError ? (
                <>
                  {tw("outcome.recheckFailed")}{" "}
                  <Button small onClick={() => check.refetch()}>
                    {tw("checkAgain")}
                  </Button>
                </>
              ) : (
                t("stop.unknown", { status })
              )}
            </p>
          ) : (
            <p className="s13" style={{ margin: 0 }}>
              <Chip tone={outcome.kind === "confirmed" ? "ok" : outcome.kind === "refused" ? "bad" : "neutral"}>{status}</Chip>{" "}
              {t(`stop.${outcome.kind}`)}
            </p>
          )}
          <div className="row">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </div>
      ) : stop.isPending || pendingElsewhere ? (
        <div role="status" aria-busy="true" className="col" style={{ gap: 10 }}>
          <span>
            <Chip tone="warn">{t("stopPending")}</Chip>
          </span>
          {!stop.isPending && <span className="s13 sub">{t("stopElsewhere")}</span>}
          <div className="row">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </div>
      ) : (
        <div className="row wrap">
          <Button onClick={onClose}>{t("keepRunning")}</Button>
          <Button variant="danger" onClick={() => stop.mutate({ taskId: task.id, reason: t("stopReason") })}>
            {t("stopConfirm")}
          </Button>
        </div>
      )}
    </div>
  );
}
