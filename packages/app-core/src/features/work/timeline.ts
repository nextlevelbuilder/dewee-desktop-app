import type { TimelineItem } from "./parse-team";

/** `unknown`: the step was open on the page read, and how it went lies in steps not read. */
export type StepState = "done" | "current" | "failed" | "stopped" | "unknown";

export interface RunStep {
  key: string;
  /** Server-provided title or tool name; null means "use a localized label for `type`". */
  title: string | null;
  type: string;
  detail?: string;
  state: StepState;
  /** The tool a tool step ran, as the server named it. */
  toolName?: string;
  /** When the server recorded the step; null when it sent no readable time. */
  at: Date | null;
  /** When the server recorded the tool's result, for a tool call whose result was read. */
  endedAt?: Date | null;
  /** The step had no outcome of its own: it was closed only because the run ended. */
  closedByRun?: boolean;
}

export type RunState = "running" | "completed" | "failed" | "cancelled" | "unknown";

export interface RunView {
  steps: RunStep[];
  run: RunState;
}

function itemState(status: string | undefined): StepState {
  switch (status) {
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
      return "stopped";
    case "started":
    case "running":
    case "waiting":
      return "current";
    default:
      return "done";
  }
}

function runState(status: string | undefined): RunState {
  switch (status) {
    case "started":
    case "running":
      return "running";
    case "completed":
    case "failed":
    case "cancelled":
      return status;
    default:
      return "unknown";
  }
}

/**
 * Fold raw run timeline items into ordered steps: a tool call and its result
 * become one step (paired by tool call id), run status items set the run state,
 * and steps left open by a finished run are closed to match it.
 *
 * The hosts' served timeline carries no tool call id, so a result without one is paired with the
 * earliest call of the same tool still waiting for its result. Results are recorded after their
 * call, in `seq` order, so this pairs them exactly unless one tool ran in parallel with itself,
 * where only which of those calls the outcome belongs to can swap. A call that has an id is
 * paired only by that id. A result with no call to pair
 * with stays a step of its own.
 *
 * `more` says the run has steps past the ones read. The server reads them in `seq` order, so
 * the run's end and the results of open steps can lie past the page: an open step is then
 * `unknown` and the run `unknown`, rather than shown in progress.
 */
export function buildRunView(items: TimelineItem[], more = false): RunView {
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  const steps: RunStep[] = [];
  const byCall = new Map<string, RunStep>();
  const awaiting: RunStep[] = [];
  let run: RunState = "unknown";

  for (const item of sorted) {
    if (item.type === "run.status") {
      run = runState(item.status);
      continue;
    }
    if (item.type === "tool.result") {
      // A result with a call id pairs only by id, every time it comes (a repeat folds in too);
      // one without pairs only with a waiting call that has no id of its own.
      const step = item.toolCallId
        ? byCall.get(item.toolCallId)
        : item.toolName
          ? awaiting.find((s) => s.toolName === item.toolName)
          : undefined;
      if (step) {
        if (awaiting.includes(step)) awaiting.splice(awaiting.indexOf(step), 1);
        step.state = itemState(item.status) === "failed" ? "failed" : "done";
        step.detail ??= item.preview;
        step.endedAt = item.createdAt;
        continue;
      }
    }
    const step: RunStep = {
      key: item.id,
      title: item.title ?? item.toolName ?? null,
      type: item.type,
      detail: item.preview,
      state: item.type === "tool.call" ? "current" : itemState(item.status),
      ...(item.toolName ? { toolName: item.toolName } : {}),
      at: item.createdAt,
    };
    if (item.type === "tool.call") {
      if (item.toolCallId) byCall.set(item.toolCallId, step);
      else awaiting.push(step);
    }
    steps.push(step);
  }

  if (run === "completed" || run === "failed" || run === "cancelled") {
    const closed: StepState = run === "completed" ? "done" : run === "failed" ? "failed" : "stopped";
    for (const step of steps)
      if (step.state === "current") {
        step.state = closed;
        step.closedByRun = true;
      }
  } else if (more) {
    for (const step of steps) if (step.state === "current") step.state = "unknown";
    run = "unknown";
  }
  return { steps, run };
}
