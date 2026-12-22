// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { act, cleanup, screen } from "@testing-library/react";
import { useParams, useSearchParams } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { type StopOutcome, type StopRequest, useLastStop, useStopTask } from "./hooks";
import { renderScreen } from "./test-utils";

/** The send function of the mounted probe, so a test can send stops for any task. */
const probe: { send?: (r: StopRequest) => Promise<StopOutcome> } = {};

/** Shows the last answered stop for the task in the route, the way a stop dialog reads it. */
function LastStop({ taskId }: { taskId: string }) {
  const last = useLastStop(taskId);
  return <output>{`${taskId}: ${last?.outcome.kind ?? "none"}`}</output>;
}

/** `?m=` names one opening: a new value mounts a new reader, as reopening a dialog does. */
function ProbeScreen() {
  const taskId = useParams().taskId ?? "";
  const opening = useSearchParams()[0].get("m") ?? "";
  probe.send = useStopTask().mutateAsync;
  return <LastStop key={opening} taskId={taskId} />;
}

const refuse = () => {
  throw new RpcError({ code: "POLICY_DENIED", message: "no" });
};

afterEach(cleanup);

describe("answered side effects", () => {
  it("never removes another item's answer when a reader's item changes in place", async () => {
    const { router } = renderScreen(ProbeScreen, {
      path: "/p/task-1?m=1",
      pattern: "/p/:taskId",
      handlers: { "native_task.stop": refuse },
    });
    // The answer for task-1 is shown; the one for task-2 is not.
    await act(async () => void (await probe.send?.({ taskId: "task-1", idempotencyKey: "k" })));
    expect(screen.getByText("task-1: refused")).toBeTruthy();
    await act(async () => void (await probe.send?.({ taskId: "task-2", idempotencyKey: "k" })));

    // A new opening for task-1 starts fresh and removes that shown answer.
    await act(async () => router.navigate("/p/task-1?m=2"));
    expect(screen.getByText("task-1: none")).toBeTruthy();

    // The same reader now follows task-2: its unseen answer is still there.
    await act(async () => router.navigate("/p/task-2?m=2"));
    expect(screen.getByText("task-2: refused")).toBeTruthy();
  });
});
