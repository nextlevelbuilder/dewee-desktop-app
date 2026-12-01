// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import TasksScreen from "../../screens/tasks";
import { expectBlocked, renderScreen } from "./test-utils";

const NO_TASKS = () => ({ tasks: [], count: 0 });
const NO_APPROVALS = () => ({ pending: [] });
const TEAMS = () => ({
  teams: [
    { id: "team-uuid-1", name: "" },
    { id: "team-uuid-2", name: "Store ops" },
  ],
  count: 2,
});
const REVIEW_TASK = {
  id: "tt-1",
  team_id: "team-uuid-1",
  subject: "Weekly report",
  status: "in_review",
  owner_agent_key: "agent-key-77",
  created_at: new Date().toISOString(),
};

afterEach(cleanup);

describe("tasks board states", () => {
  it("reports a task load failure instead of 'no work in flight'", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "teams.list": () => ({ teams: [], count: 0 }),
        "native_task.list": () => {
          throw new Error("socket closed");
        },
      },
    });
    expect(await screen.findByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("says a malformed task list can't be read", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": NO_APPROVALS, "teams.list": () => ({ teams: [], count: 0 }), "native_task.list": () => ({}) },
    });
    expect(await screen.findByText("This reply couldn't be read", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("explains a team task failure with a retry, never an empty board", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        },
      },
    });
    expect(await screen.findByText("Team tasks couldn't load", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("says task status is off instead of showing an empty board", () => {
    renderScreen(TasksScreen, { path: "/tasks", capabilities: {} });
    expect(screen.getByText("Task status isn't available yet")).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("names teams and agents without raw identifiers", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => ({ tasks: [REVIEW_TASK], count: 1 }),
      },
    });
    expect(await screen.findByText("Weekly report")).toBeTruthy();
    expect(screen.getByRole("option", { name: "Untitled team 1" })).toBeTruthy();
    expect(screen.queryByText(/team-uuid-1/)).toBeNull();
    expect(screen.queryByText(/agent-key-77/)).toBeNull();
  });

  it("keeps accept and request changes reachable with the reason outside demo", async () => {
    const { request } = renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => ({ tasks: [REVIEW_TASK], count: 1 }),
      },
    });
    await screen.findByText("Weekly report");
    expectBlocked(screen.getByRole("button", { name: "Accept" }), /needs a server method/, request);
    expectBlocked(screen.getByRole("button", { name: "Changes" }), /needs a server method/, request);
    expectBlocked(screen.getByRole("button", { name: "+ New task" }), /isn't available yet/, request);
  });
});
