// @vitest-environment jsdom
import type { ClientMethod } from "@dewee/core";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import McpTaskScreen from "../../screens/mcp-task";
import TasksScreen from "../../screens/tasks";
import { expectBlocked, renderScreen } from "./test-utils";

const calls = (request: { mock: { calls: unknown[][] } }, method: ClientMethod) => request.mock.calls.filter(([m]) => m === method).length;

const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  parent_agent_key: "agent-key-9f2",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};

afterEach(() => cleanup());

describe("work lists cut off by the page size", () => {
  const CAPPED = "Each list here shows at most 100 items, so some may be missing.";

  it("says the board may be missing items when the server holds more tasks", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      capabilities: { tasks: "live", "team-tasks": "gated", approvals: "live" },
      handlers: {
        "exec.approval.list": () => ({ pending: [], more: false }),
        "native_task.list": () => ({ tasks: [TASK], more: true }),
      },
    });
    expect(await screen.findByText("Restock report")).toBeTruthy();
    expect(screen.getByText(CAPPED)).toBeTruthy();
  });

  it("says nothing about a cut-off list when every item is shown", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      capabilities: { tasks: "live", "team-tasks": "gated", approvals: "live" },
      handlers: {
        "exec.approval.list": () => ({ pending: [], more: false }),
        "native_task.list": () => ({ tasks: [TASK], more: false }),
      },
    });
    expect(await screen.findByText("Restock report")).toBeTruthy();
    expect(screen.queryByText(CAPPED)).toBeNull();
  });

  it("says the Inbox may be missing requests when the server holds more approvals", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      capabilities: { tasks: "live", approvals: "live", inbox: "live" },
      handlers: {
        "exec.approval.list": () => ({ pending: [], more: true }),
        "native_task.list": () => ({ tasks: [], more: false }),
      },
    });
    expect(await screen.findByText(CAPPED)).toBeTruthy();
  });
});

describe("work features the server does not offer", () => {
  it("reads no team tasks while the work group's teams entry is off", async () => {
    const { request } = renderScreen(TasksScreen, {
      path: "/tasks",
      capabilities: { tasks: "live", "team-tasks": "gated", approvals: "live" },
      handlers: {
        "exec.approval.list": () => ({ pending: [] }),
        "native_task.list": () => ({ tasks: [TASK], count: 1 }),
        "teams.list": () => ({ teams: [] }),
      },
    });
    expect(await screen.findByText("Restock report")).toBeTruthy();
    expect(calls(request, "native_task.list")).toBeGreaterThan(0);
    expect(calls(request, "teams.list")).toBe(0);
    expect(screen.queryByText("Team tasks couldn't load")).toBeNull();
  });

  it("says a team task link needs team management, and reads no team task, while the teams entry is off", async () => {
    const id = "6b1f3c2a-1d4e-4f5a-9b8c-7d6e5f4a3b2c";
    const { request } = renderScreen(McpTaskScreen, {
      path: `/tasks/${id}?team=${id}`,
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "team-tasks": "gated" },
      handlers: { "teams.tasks.get": () => ({ task: null }) },
    });
    expect(await screen.findByText("Team tasks aren't available to you")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Tasks" })).toBeTruthy();
    expect(calls(request, "teams.tasks.get")).toBe(0);
    expect(calls(request, "native_task.get")).toBe(0);
  });

  it("offers no live cancel while the server does not serve stopping a task, and sends no stop", async () => {
    const { request } = renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "gated" },
      handlers: { "native_task.get": () => TASK, "native_task.stop": () => ({ stopped: true }) },
    });
    const cancel = await screen.findByRole("button", { name: "Cancel task" });
    expectBlocked(cancel, "isn't available on this Dewee server yet", request);
    expect(screen.queryByRole("dialog", { name: "Cancel this task?" })).toBeNull();
    expect(calls(request, "native_task.stop")).toBe(0);
  });

  it("asks an owner or admin to sign in again when this sign-in lacks workspace controls", async () => {
    const { request } = renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "task-stop": "gated" },
      reasons: { "task-stop": "scope-required" },
      handlers: { "native_task.get": () => TASK },
    });
    const cancel = await screen.findByRole("button", { name: "Cancel task" });
    expectBlocked(cancel, /owner or admin of this workspace, sign in again and allow workspace controls/, request);
    expect(screen.getByRole("link", { name: "Sign in again" }).getAttribute("href")).toBe("/login");
  });

  it("shows no cancel to a member the server would refuse", async () => {
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live", "task-stop": "gated" },
      reasons: { "task-stop": "forbidden" },
      handlers: { "native_task.get": () => TASK },
    });
    expect(await screen.findByRole("heading", { name: "Restock report" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
  });
});
