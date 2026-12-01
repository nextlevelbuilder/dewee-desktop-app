// @vitest-environment jsdom
import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import McpTaskScreen from "../../screens/mcp-task";

const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  display_state: "running",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderTask(handlers: Partial<Record<ClientMethod, FixtureHandler>>) {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport(handlers),
    capabilities: createCapabilities({ tasks: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter([{ path: "/tasks/:taskId", element: <McpTaskScreen /> }], {
    initialEntries: ["/tasks/task-1"],
  });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

async function confirmStop() {
  fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
  const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
  return dialog;
}

afterEach(cleanup);

describe("task stop flow", () => {
  it("shows pending until the server confirms the task stopped", async () => {
    let task = TASK;
    const answer = deferred<unknown>();
    const stop = vi.fn((params: unknown) => {
      expect(params).toEqual({ taskId: "task-1", reason: "Cancelled from the task view" });
      return answer.promise;
    });
    renderTask({ "native_task.get": () => task, "native_task.stop": stop });
    const dialog = await confirmStop();
    expect(await within(dialog).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    expect(within(dialog).queryByText("The task is stopped.")).toBeNull();
    task = { ...TASK, status: "cancelled", display_state: "stopped" };
    await act(async () => answer.resolve(task));
    expect(await within(dialog).findByText("The task is stopped.")).toBeTruthy();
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
    expect(get.mock.calls.length).toBeGreaterThan(1);
    expect(stop).toHaveBeenCalledTimes(1);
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
});
