// @vitest-environment jsdom
import { type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import McpTaskScreen from "../../screens/mcp-task";
import { StopDialog } from "../../screens/mcp-task/stop-dialog";
import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";
import { type NativeTask, parseNativeTask } from "./parse";
import { expectBlocked, renderScreen } from "./test-utils";

const KEY = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

const KEEP_OPEN = () => {};

/** An open stop dialog, starting on `task`, that a test can hand over to another task. */
const openStopHarness: { task: NativeTask | null; handOver: (task: NativeTask) => void } = { task: null, handOver: () => {} };
function OpenStopDialog() {
  const [task, setTask] = useState(openStopHarness.task);
  openStopHarness.handOver = setTask;
  return task ? <StopDialog task={task} open onClose={KEEP_OPEN} /> : null;
}

const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  parent_agent_key: "agent-key-9f2",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderTask(handlers: Partial<Record<ClientMethod, FixtureHandler>>, strict = false) {
  return renderScreen(McpTaskScreen, {
    path: "/tasks/task-1",
    pattern: "/tasks/:taskId",
    handlers,
    capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
    strict,
  });
}

async function openStop() {
  fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
  return screen.findByRole("dialog", { name: "Cancel this task?" });
}

async function confirmStop() {
  const dialog = await openStop();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
  return dialog;
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

describe("task stop flow", () => {
  it("shows pending until the server confirms the task stopped", async () => {
    let task = TASK;
    const answer = deferred<unknown>();
    const stop = vi.fn((params: unknown) => {
      expect(params).toEqual({ taskId: "task-1", idempotencyKey: KEY });
      return answer.promise;
    });
    renderTask({ "native_task.get": () => task, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    expect(within(dialog).queryByText("The task is stopped.")).toBeNull();
    task = { ...TASK, status: "cancelled" };
    await act(async () => answer.resolve(task));
    expect(await within(dialog).findByText("The task is stopped.")).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("sends one stop when confirm is clicked twice before re-rendering", async () => {
    const stop = vi.fn(() => deferred<unknown>().promise);
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    const confirm = within(dialog).getByRole("button", { name: "Cancel task" });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await within(dialog).findByText("Waiting for Dewee to confirm…");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does not claim a stop when the task had already completed", async () => {
    const done = { ...TASK, status: "completed" };
    renderTask({ "native_task.get": () => TASK, "native_task.stop": () => done });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/ended on its own before the cancel arrived/)).toBeTruthy();
    expect(within(dialog).queryByText("The task is stopped.")).toBeNull();
  });

  it("re-checks when the server answers with an unknown outcome", async () => {
    const get = vi.fn(() => TASK);
    const stop = vi.fn(() => ({ ...TASK, display_state: "outcome_unknown" }));
    renderTask({ "native_task.get": get, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    expect(get.mock.calls.length).toBeGreaterThan(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("re-checks an unknown outcome without resending", async () => {
    const get = vi.fn(() => TASK);
    const stop = vi.fn(() => {
      throw new Error("socket closed");
    });
    renderTask({ "native_task.get": get, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel again…" })).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("cancels again under the same key after a 503, and under a new key once Dewee answered", async () => {
    const keys: string[] = [];
    const answers: (() => unknown)[] = [
      () => {
        throw new RpcError({ code: "UNAVAILABLE", message: "still running", retryable: true });
      },
      () => {
        throw new RpcError({ code: "POLICY_DENIED", message: "no" });
      },
      () => ({ ...TASK, status: "cancelled" }),
    ];
    const stop = vi.fn((params: unknown) => {
      keys.push((params as { idempotencyKey: string }).idempotencyKey);
      return answers[keys.length - 1]?.();
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    const dialog = await confirmStop();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Cancel again…" }));
    // Cancelling again is still the person's own confirmation: nothing was sent yet.
    expect(stop).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Dewee refused to stop this task/)).toBeTruthy();
    expect(keys).toEqual([KEY, keys[0]]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    const reopened = await confirmStop();
    expect(await within(reopened).findByText("The task is stopped.")).toBeTruthy();
    expect(keys[2]).toEqual(KEY);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("keeps the unconfirmed key when the repeat is paused and the dialog is closed and reopened", async () => {
    const keys: string[] = [];
    const answers: (() => unknown)[] = [
      () => {
        throw new Error("socket closed");
      },
      () => {
        throw new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "", retryable: true });
      },
      () => ({ ...TASK, status: "cancelled" }),
    ];
    const stop = vi.fn((params: unknown) => {
      keys.push((params as { idempotencyKey: string }).idempotencyKey);
      return answers[keys.length - 1]?.();
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    const dialog = await confirmStop();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Cancel again…" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Changes are paused/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const reopened = await confirmStop();
    expect(await within(reopened).findByText("The task is stopped.")).toBeTruthy();
    expect(keys).toEqual([KEY, keys[0], keys[0]]);
  });

  it("says so when the re-check fails and re-checks only on request", async () => {
    let getFails = false;
    const get = vi.fn(() => {
      if (getFails) throw new Error("offline");
      return TASK;
    });
    const stop = vi.fn(() => {
      getFails = true;
      throw new Error("socket closed");
    });
    renderTask({ "native_task.get": get, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/couldn't re-check yet/, undefined, { timeout: 4000 })).toBeTruthy();
    getFails = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("explains a refusal without claiming who may stop the task", async () => {
    renderTask({
      "native_task.get": () => TASK,
      "native_task.stop": () => {
        throw new RpcError({ code: "UNAUTHORIZED", message: "no" });
      },
    });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/Dewee refused to stop this task/)).toBeTruthy();
  });

  it.each([false, true])("shows a refusal with no retry, then a reopened dialog starts fresh (StrictMode: %s)", async (strict) => {
    const stop = vi.fn(() => {
      throw new RpcError({ code: "POLICY_DENIED", message: "no" });
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop }, strict);
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/a workspace policy doesn't allow stopping it/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Cancel again…" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    // Reopened: the old answer is gone, and keeping the task running sends nothing.
    let reopened = await openStop();
    expect(within(reopened).queryByText(/Dewee refused to stop this task/)).toBeNull();
    fireEvent.click(within(reopened).getByRole("button", { name: "Keep running" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);

    // A new, deliberate request is the person's choice, and Dewee decides it again.
    reopened = await openStop();
    expect(within(reopened).queryByText(/Dewee refused to stop this task/)).toBeNull();
    fireEvent.click(within(reopened).getByRole("button", { name: "Cancel task" }));
    expect(await within(reopened).findByText(/Dewee refused to stop this task/)).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("shows an answer that arrived after closing once, then starts fresh (StrictMode: %s)", async (strict) => {
    const answer = deferred<unknown>();
    const stop = vi.fn(() => answer.promise);
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop }, strict);
    const dialog = await confirmStop();
    await within(dialog).findByText("Waiting for Dewee to confirm…");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await act(async () => answer.reject(new RpcError({ code: "POLICY_DENIED", message: "no" })));

    // Nobody saw the answer yet: the next opening shows it.
    let reopened = await openStop();
    expect(await within(reopened).findByText(/a workspace policy doesn't allow stopping it/)).toBeTruthy();
    fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));

    // It was shown: the opening after that starts fresh.
    reopened = await openStop();
    expect(within(reopened).queryByText(/Dewee refused to stop this task/)).toBeNull();
    expect(within(reopened).getByRole("button", { name: "Cancel task" })).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown outcome through reopening, re-checked and never resent", async () => {
    const get = vi.fn(() => TASK);
    const stop = vi.fn(() => {
      throw new Error("socket closed");
    });
    renderTask({ "native_task.get": get, "native_task.stop": stop }, true);
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const reopened = await openStop();
    expect(await within(reopened).findByText(/the task now shows as: Running/)).toBeTruthy();
    expect(await within(reopened).findByRole("button", { name: "Cancel again…" })).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps an earlier attempt that may not have finished through reopening (StrictMode: %s)", async (strict) => {
    const stop = vi.fn(() => {
      throw new RpcError({ code: "FAILED_PRECONDITION", message: "earlier attempt" });
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop }, strict);
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    for (let i = 0; i < 2; i++) {
      const reopened = await openStop();
      // Not a fresh confirmation: the earlier attempt is shown with its re-check.
      expect(await within(reopened).findByText(/the task now shows as: Running/)).toBeTruthy();
      expect(within(reopened).queryByRole("button", { name: "Cancel task" })).toBeNull();
      fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("reads the task again when a reopened dialog shows an unknown outcome", async () => {
    let task = TASK;
    const get = vi.fn(() => task);
    const stop = vi.fn(() => {
      throw new Error("socket closed");
    });
    renderTask({ "native_task.get": get, "native_task.stop": stop }, true);
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    // Meanwhile the stop took effect on the server.
    task = { ...TASK, status: "cancelled" };
    const reads = get.mock.calls.length;
    const reopened = await openStop();
    expect(await within(reopened).findByText(/the task now shows as: Stopped/)).toBeTruthy();
    expect(get.mock.calls.length).toBeGreaterThan(reads);
    expect(within(reopened).queryByRole("button", { name: "Cancel again…" })).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("closes the confirmation when Back or Forward moves to another task (StrictMode: %s)", async (strict) => {
    const tasks: Record<string, typeof TASK> = {
      "task-1": TASK,
      "task-2": { ...TASK, task_id: "task-2", subject: "Price check" },
    };
    const stop = vi.fn();
    const { router } = renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
      strict,
      handlers: {
        "native_task.get": (params) => tasks[(params as { taskId: string }).taskId],
        "native_task.stop": stop,
      },
    });
    await screen.findByText("Restock report");
    await act(async () => router.navigate("/tasks/task-2"));
    const dialog = await openStop();
    expect(within(dialog).getByText(/Price check/)).toBeTruthy();

    // Back to the first task: the confirmation for the second one does not follow.
    await act(async () => router.navigate(-1));
    expect(await screen.findByRole("heading", { name: "Restock report" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Forward again: it does not come back by itself either.
    await act(async () => router.navigate(1));
    expect(await screen.findByRole("heading", { name: "Price check" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });

  it("never shows the confirmation for the task Back returns to, not even for one render", async () => {
    const tasks: Record<string, typeof TASK> = {
      "task-1": TASK,
      "task-2": { ...TASK, task_id: "task-2", subject: "Price check" },
    };
    const { router } = renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
      handlers: { "native_task.get": (params) => tasks[(params as { taskId: string }).taskId], "native_task.stop": vi.fn() },
    });
    await screen.findByText("Restock report");
    await act(async () => router.navigate("/tasks/task-2"));
    await openStop();
    // Everything added to the page from here on, including what a later render removes again.
    const added: string[] = [];
    const record = (records: MutationRecord[]) => {
      for (const r of records) for (const node of r.addedNodes) added.push(node.textContent ?? "");
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await act(async () => router.navigate(-1));
    expect(await screen.findByRole("heading", { name: "Restock report" })).toBeTruthy();
    record(observer.takeRecords());
    observer.disconnect();
    expect(added.join("\n")).not.toContain("“Restock report” stops now");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("starts a fresh confirmation when an open dialog is handed another task", async () => {
    const answer = deferred<unknown>();
    const stop = vi.fn(() => answer.promise);
    const first = parseNativeTask(TASK);
    const second = parseNativeTask({ ...TASK, task_id: "task-2", subject: "Price check" });
    if (!first || !second) throw new Error("test tasks must parse");
    openStopHarness.task = first;
    renderScreen(OpenStopDialog, {
      path: "/tasks/task-1",
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
      handlers: { "native_task.stop": stop },
    });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel task" }));
    expect(await screen.findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    act(() => openStopHarness.handOver(second));
    // Nothing of the first task's flow carries over: the second task gets its own confirmation.
    const dialog = screen.getByRole("dialog", { name: "Cancel this task?" });
    expect(within(dialog).getByText(/“Price check” stops now/)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel task" })).toBeTruthy();
    expect(within(dialog).queryByText("Waiting for Dewee to confirm…")).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ taskId: "task-1", idempotencyKey: KEY }, expect.anything(), {});
    await act(async () => answer.resolve(null));
  });

  it("never queues a stop while offline or replays it on reconnect", async () => {
    const stop = vi.fn(() => {
      throw new Error("network down");
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    act(() => onlineManager.setOnline(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/You're offline/)).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
    act(() => onlineManager.setOnline(true));
    expect(await within(dialog).findByText(/the task now shows as: Running/)).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("says a stop held while the workspace is confirmed was paused, not that the task is gone", async () => {
    const stop = vi.fn(() => {
      throw new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "", retryable: true });
    });
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/Not sent. Changes are paused while Dewee confirms which workspace is active/)).toBeTruthy();
    expect(within(dialog).getByText("Paused")).toBeTruthy();
    expect(within(dialog).queryByText(/can't find this task/)).toBeNull();
    expect(within(dialog).queryByText("Stale")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel again…" }));
    expect(within(dialog).getByRole("button", { name: "Cancel task" })).toBeTruthy();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("uses neutral words when the task can no longer be found", async () => {
    renderTask({
      "native_task.get": () => TASK,
      "native_task.stop": () => {
        throw new RpcError({ code: "NOT_FOUND", message: "gone" });
      },
    });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText(/can't find this task for you any more/)).toBeTruthy();
  });
});

describe("task view states", () => {
  it("keeps cancel reachable with a reason when the task is not running", async () => {
    const { request } = renderTask({ "native_task.get": () => ({ ...TASK, status: "completed" }) });
    expectBlocked(await screen.findByRole("button", { name: "Cancel task" }), "Only a running task can be cancelled.", request);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a neutral agent label, keeping the key in technical details", async () => {
    renderTask({ "native_task.get": () => TASK });
    await screen.findByRole("heading", { name: "Restock report" });
    expect(screen.getByText(/· Agent/)).toBeTruthy();
    expect(screen.getByText("agent-key-9f2").closest("details")).toBeTruthy();
  });

  it("says the feature is off instead of 'not found'", () => {
    renderScreen(McpTaskScreen, { path: "/tasks/task-1", pattern: "/tasks/:taskId", capabilities: {} });
    expect(screen.getByText("Task details aren't available yet")).toBeTruthy();
    expect(screen.queryByText("Task not found")).toBeNull();
  });

  it("offers no retry for a request Dewee rejects", async () => {
    renderTask({
      "native_task.get": () => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "bad" });
      },
    });
    expect(await screen.findByText(/turned this request down/, undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Tasks" })).toBeTruthy();
  });
});
