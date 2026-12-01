// @vitest-environment jsdom
import { type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import InboxScreen from "../../screens/inbox";
import McpTaskScreen from "../../screens/mcp-task";
import TasksScreen from "../../screens/tasks";
import { renderScreen } from "./test-utils";

/**
 * The work screens explain failures with the shared classifier: reads follow the read
 * rule (an unflagged INTERNAL may be asked again), side effects never are retried and
 * reconcile an unknown outcome instead.
 */

const APPROVAL = {
  id: "apv-1",
  commandSummary: "Send restock quote",
  command: "python send_quote.py --quote 142",
  approveAllowed: true,
  agentId: "agent-1",
  riskClass: "external_send",
  status: "pending",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
  workingDirectory: "workspace/quotes",
  durable: true,
};

const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  parent_agent_key: "agent-key-9f2",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};

const AFTER_RETRY = { timeout: 4000 };
const NO_TASKS = () => ({ tasks: [], count: 0 });
const rpc =
  (code: string, extra: { retryable?: boolean; retryAfterMs?: number } = {}) =>
  () => {
    throw new RpcError({ code, message: code, ...extra });
  };
const calls = (request: { mock: { calls: unknown[][] } }, method: ClientMethod) => request.mock.calls.filter(([m]) => m === method).length;
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent;

/** A stand-in Login page that shows where sign-in was asked to return. */
function InboxOrLogin() {
  const location = useLocation();
  if (location.pathname !== "/login") return <InboxScreen />;
  const from = (location.state as { from?: string } | null)?.from;
  return <p>Login page, return to {from ?? "nowhere"}</p>;
}

function renderInbox(handlers: Partial<Record<ClientMethod, FixtureHandler>>) {
  return renderScreen(InboxOrLogin, {
    path: "/inbox?tab=needs-me",
    pattern: "*",
    handlers: { "native_task.list": NO_TASKS, ...handlers },
  });
}

async function openApproval() {
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  return screen.findByRole("dialog", { name: "Dewee approval" });
}

afterEach(cleanup);

describe("work reads follow the shared read rule", () => {
  it("asks again once after an unflagged INTERNAL, then offers Try again, which sends one request", async () => {
    const { request } = renderInbox({ "exec.approval.list": rpc("INTERNAL") });
    expect(await screen.findByText("This didn't load. Your data is safe; try again in a moment.", undefined, AFTER_RETRY)).toBeTruthy();
    // The server answered, so the words do not say it didn't.
    expect(screen.queryByText(/didn't answer/)).toBeNull();
    expect(calls(request, "exec.approval.list")).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(calls(request, "exec.approval.list")).toBe(3);
  });

  it("keeps an INTERNAL the server flags as not retryable final, with the next action instead", async () => {
    const { request } = renderInbox({ "exec.approval.list": rpc("INTERNAL", { retryable: false }) });
    expect(await screen.findByText(/trying again won't help/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Chat" })).toBeTruthy();
    expect(calls(request, "exec.approval.list")).toBe(1);
  });

  it("says Dewee didn't answer only when no server answer arrived", async () => {
    renderInbox({
      "exec.approval.list": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(await screen.findByText("Dewee didn't answer. Your data is safe; try again.", undefined, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("signed out: offers sign-in that returns to this page, and never asks again by itself", async () => {
    const { request } = renderInbox({ "exec.approval.list": rpc("UNAUTHENTICATED") });
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(calls(request, "exec.approval.list")).toBe(1);
    fireEvent.click(screen.getByRole("link", { name: "Sign in again" }));
    expect(await screen.findByText("Login page, return to /inbox?tab=needs-me")).toBeTruthy();
  });

  it("gives a lost membership its own words, not a generic access denial", async () => {
    renderInbox({ "exec.approval.list": rpc("TENANT_ACCESS_REVOKED") });
    expect(await screen.findByText("You're no longer a member of this workspace")).toBeTruthy();
    expect(screen.queryByText("You don't have access to this")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("leaves a server wait over 5 s to the person: no automatic retry, and Try again counts down", async () => {
    const { request } = renderInbox({ "exec.approval.list": rpc("RATE_LIMITED", { retryable: true, retryAfterMs: 9000 }) });
    const button = await screen.findByRole("button", { name: "Try again" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(reasonOf(button)).toMatch(/^You can try again in [89] s\.$/);
    fireEvent.click(button);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(calls(request, "exec.approval.list")).toBe(1);
    // The countdown moves on without a re-render from outside.
    expect(reasonOf(button)).toMatch(/^You can try again in [78] s\.$/);
  });

  it("offers Try again on the tasks board's teams notice only when asking again can help", async () => {
    const { request } = renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": () => ({ pending: [] }), "native_task.list": NO_TASKS, "teams.list": rpc("INTERNAL") },
    });
    const button = await screen.findByRole("button", { name: "Try again" }, AFTER_RETRY);
    expect(calls(request, "teams.list")).toBe(2);
    fireEvent.click(button);
    expect(calls(request, "teams.list")).toBe(3);
    cleanup();
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": () => ({ pending: [] }), "native_task.list": NO_TASKS, "teams.list": rpc("PERMISSION_DENIED") },
    });
    expect(await screen.findByText("Team tasks couldn't load")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("explains a task that is not there with its own notice, not a load error", async () => {
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live" },
      handlers: { "native_task.get": rpc("NOT_FOUND") },
    });
    expect(await screen.findByText("Task not found")).toBeTruthy();
    expect(screen.queryByText("Couldn't load this")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Tasks" })).toBeTruthy();
  });
});

describe("work side effects never retry and reconcile an unknown outcome", () => {
  it.each([
    ["approve", "exec.approval.approve"],
    ["deny", "exec.approval.deny"],
  ] as const)("%s: INTERNAL is sent once, reported as unknown, and re-checked before anything is offered again", async (kind, method) => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const effect = vi.fn(rpc("INTERNAL"));
    renderInbox({ "exec.approval.list": list, [method]: effect });
    const dialog = await openApproval();
    const listCalls = list.mock.calls.length;
    if (kind === "approve") {
      fireEvent.click(within(dialog).getByRole("button", { name: "Approve once…" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run once" }));
    } else {
      fireEvent.click(within(dialog).getByRole("button", { name: "Deny…" }));
      fireEvent.change(within(dialog).getByLabelText("Reason (required)"), { target: { value: "Use the other supplier" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Deny request" }));
    }
    expect(await within(dialog).findByText(/Dewee didn't confirm the outcome\. We checked again:/)).toBeTruthy();
    expect(within(dialog).getByText("Outcome unknown")).toBeTruthy();
    expect(within(dialog).getByText(/it is still waiting for a decision\. Nothing was resent\./)).toBeTruthy();
    // Reconciled against the server, never resent, and not even after the read rule's backoff.
    expect(list.mock.calls.length).toBeGreaterThan(listCalls);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("stop: INTERNAL is sent once, reported as unknown with the task's checked state, and never resent", async () => {
    const get = vi.fn(() => TASK);
    const stop = vi.fn(rpc("INTERNAL"));
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live" },
      handlers: { "native_task.get": get, "native_task.stop": stop },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    const reads = get.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Dewee didn't confirm\. We checked again; the task now shows as: Running\./)).toBeTruthy();
    expect(get.mock.calls.length).toBeGreaterThan(reads);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("signed out: a decision refused for an expired session says so and offers sign-in, with nothing resent", async () => {
    const approve = vi.fn(rpc("UNAUTHENTICATED"));
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    const dialog = await openApproval();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve once…" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run once" }));
    expect(await within(dialog).findByText(/Dewee didn't take this decision because your session has expired/)).toBeTruthy();
    expect(within(dialog).queryByText(/Dewee refused this decision/)).toBeNull();
    expect(within(dialog).getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("signed out: a stop refused for an expired session says so and offers sign-in", async () => {
    const stop = vi.fn(rpc("IDENTITY_REQUIRED", { retryable: true }));
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live" },
      handlers: { "native_task.get": () => TASK, "native_task.stop": stop },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Dewee didn't take this cancel because your session has expired/)).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Cancel again…" })).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("gives a stop refused for a lost membership its reason, by kind rather than by code", async () => {
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      capabilities: { tasks: "live" },
      handlers: { "native_task.get": () => TASK, "native_task.stop": rpc("TENANT_ACCESS_REVOKED") },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Reason: your access to this workspace was removed\./)).toBeTruthy();
  });
});
