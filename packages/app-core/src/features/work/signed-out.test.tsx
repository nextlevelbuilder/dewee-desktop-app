// @vitest-environment jsdom
import { act, cleanup, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import McpTaskScreen from "../../screens/mcp-task";
import TasksScreen from "../../screens/tasks";
import { useSession } from "../../shell/session";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};
const HANDLERS = {
  "exec.approval.list": () => ({ pending: [] }),
  "native_task.list": () => ({ tasks: [TASK], count: 1 }),
  "native_task.get": () => TASK,
  "teams.list": () => ({ teams: [], count: 0 }),
};

const SCREENS: { name: string; Screen: ComponentType; path: string; pattern?: string; off: string }[] = [
  { name: "Inbox", Screen: InboxScreen, path: "/inbox?tab=waiting", off: "Task status isn't offered by your Dewee server yet." },
  { name: "Tasks board", Screen: TasksScreen, path: "/tasks", off: "Task status isn't available yet" },
  {
    name: "Task detail",
    Screen: McpTaskScreen,
    path: "/tasks/task-1",
    pattern: "/tasks/:taskId",
    off: "Task details aren't available yet",
  },
];

afterEach(() => {
  cleanup();
  useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE);
});

describe("work screens without a signed-in user", () => {
  it.each(SCREENS)("$name shows the signed-out state with sign-in, then loads once someone signs in", async ({ Screen, path, pattern }) => {
    const { router, request } = renderScreen(Screen, { path, pattern, handlers: HANDLERS, signedOut: true });
    expect(screen.getByRole("status").textContent).toContain("Sign in to see this");
    expect(request).not.toHaveBeenCalled();

    // Sign-in returns to this exact page.
    const signIn = screen.getByRole("link", { name: "Sign in" });
    expect(signIn.getAttribute("href")).toBe("/login");
    await act(async () => signIn.click());
    expect(router.state.location.pathname).toBe("/login");
    expect(router.state.location.state).toEqual({ from: path });

    // Recovery: back on the page once an identity is known, the work data loads.
    await act(async () => router.navigate(-1));
    act(() => useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE));
    expect(await screen.findByText("Restock report")).toBeTruthy();
    expect(screen.queryByText("Sign in to see this")).toBeNull();
  });

  it.each(SCREENS)("$name does not ask to sign in while a restored session's identity is on the way", ({ Screen, path, pattern }) => {
    const { adapter } = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { request } = renderScreen(Screen, { path, pattern, handlers: HANDLERS, signedOut: true, adapter });
    expect(screen.queryByText("Sign in to see this")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(SCREENS)("$name keeps saying its features are off, which signing in would not change", ({ Screen, path, pattern, off }) => {
    const { request } = renderScreen(Screen, { path, pattern, handlers: HANDLERS, signedOut: true, capabilities: {} });
    expect(screen.getByText(off)).toBeTruthy();
    expect(screen.queryByText("Sign in to see this")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(SCREENS)("$name keeps its loading state while the sign-in adapter is still loading", ({ Screen, path, pattern }) => {
    // A demo runtime's simulated adapter is loading until the demo module registers, which it never does here.
    const { container, request } = renderScreen(Screen, { path, pattern, handlers: HANDLERS, signedOut: true, demo: true });
    expect(screen.queryByText("Sign in to see this")).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(SCREENS)("$name names the signed-out page with a heading", ({ Screen, path, pattern }) => {
    renderScreen(Screen, { path, pattern, handlers: HANDLERS, signedOut: true });
    const heading = screen.getByRole("heading", { level: 1, name: "Sign in to see this" });
    expect(screen.getByRole("main", { name: "Sign in to see this" }).contains(heading)).toBe(true);
  });
});
