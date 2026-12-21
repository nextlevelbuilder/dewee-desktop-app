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
 * `more` says the run has steps past the ones read. The server reads them in `seq` order, so
 * the run's end and the results of open steps can lie past the page: an open step is then
 * `unknown` and the run `unknown`, rather than shown in progress.
 */
export function buildRunView(items: TimelineItem[], more = false): RunView {
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  const steps: RunStep[] = [];
  const byCall = new Map<string, RunStep>();
  let run: RunState = "unknown";

  for (const item of sorted) {
    if (item.type === "run.status") {
      run = runState(item.status);
      continue;
    }
    if (item.type === "tool.result" && item.toolCallId && byCall.has(item.toolCallId)) {
      const step = byCall.get(item.toolCallId)!;
      step.state = itemState(item.status) === "failed" ? "failed" : "done";
      step.detail ??= item.preview;
      continue;
    }
    const step: RunStep = {
      key: item.id,
      title: item.title ?? item.toolName ?? null,
      type: item.type,
      detail: item.preview,
      state: item.type === "tool.call" ? "current" : itemState(item.status),
    };
    if (item.type === "tool.call" && item.toolCallId) byCall.set(item.toolCallId, step);
    steps.push(step);
  }

  if (run === "completed" || run === "failed" || run === "cancelled") {
    const closed: StepState = run === "completed" ? "done" : run === "failed" ? "failed" : "stopped";
    for (const step of steps) if (step.state === "current") step.state = closed;
  } else if (more) {
    for (const step of steps) if (step.state === "current") step.state = "unknown";
    run = "unknown";
  }
  return { steps, run };
}
