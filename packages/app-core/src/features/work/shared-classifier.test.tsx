// @vitest-environment jsdom
import { type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

/** Approve the request shown in `dialog`, through its confirmation. */
function approveIn(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve once…" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run once" }));
}

/** Open the stop confirmation on the task detail screen and confirm it. */
async function stopTask() {
  fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
  const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
  return dialog;
}

function renderTask(handlers: Partial<Record<ClientMethod, FixtureHandler>>) {
  return renderScreen(McpTaskScreen, {
    path: "/tasks/task-1",
    pattern: "/tasks/:taskId",
    capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
    handlers,
  });
}

/**
 * A read that fails twice with an unflagged UNAVAILABLE (the read rule asks again once),
 * then holds the person's Try again until `fail` is called.
 */
function failsThenHolds() {
  let n = 0;
  const held: { fail?: () => void; answer?: (value: unknown) => void; refuse?: (error: unknown) => void } = {};
  const handler = vi.fn(() => {
    n += 1;
    if (n <= 2) throw new RpcError({ code: "UNAVAILABLE", message: "busy" });
    return new Promise((resolve, reject) => {
      held.fail = () => reject(new RpcError({ code: "UNAVAILABLE", message: "busy" }));
      held.answer = resolve;
      held.refuse = reject;
    });
  });
  return { handler, held };
}

/**
 * The person's Try again in `scope` keeps the notice and the same focused button in place
 * while it runs (inert, "Trying again…", no skeleton) and after it fails again.
 */
async function expectRetryInPlace(held: { fail?: () => void }, scope: () => HTMLElement = () => document.body) {
  const button = await within(scope()).findByRole("button", { name: "Try again" }, AFTER_RETRY);
  const notice = button.closest('[role="alert"], [role="status"]') ?? button.parentElement;
  button.focus();
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
  expect(button.isConnected).toBe(true);
  expect(notice?.isConnected).toBe(true);
  expect(document.activeElement).toBe(button);
  expect(reasonOf(button)).toBe("Trying again…");
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  await act(async () => held.fail?.());
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
  expect(button.isConnected).toBe(true);
  expect(document.activeElement).toBe(button);
}

afterEach(() => {
  try {
    cleanup();
  } finally {
    vi.useRealTimers();
  }
});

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
    // The clock and every timer move only when the test moves them, so a busy machine
    // cannot hold a tick back. Timers due now (the query cache notifies on one) run
    // without moving the clock.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { request } = renderInbox({ "exec.approval.list": rpc("RATE_LIMITED", { retryable: true, retryAfterMs: 9000 }) });
    for (let i = 0; i < 50 && !screen.queryByRole("button", { name: "Try again" }); i++) {
      await act(() => vi.advanceTimersByTimeAsync(0));
    }
    const button = screen.getByRole("button", { name: "Try again" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(reasonOf(button)).toBe("You can try again in 9 s.");
    fireEvent.click(button);
    // The countdown moves on without a re-render from outside: one tick a second.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(reasonOf(button)).toBe("You can try again in 8 s.");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(reasonOf(button)).toBe("You can try again in 7 s.");
    expect(calls(request, "exec.approval.list")).toBe(1);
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
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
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
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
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
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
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
      capabilities: { tasks: "live", "team-tasks": "live", "task-stop": "live" },
      handlers: { "native_task.get": () => TASK, "native_task.stop": rpc("TENANT_ACCESS_REVOKED") },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
    expect(await within(dialog).findByText(/Reason: your access to this workspace was removed\./)).toBeTruthy();
  });
});

describe("side-effect answers that cannot say the change did not run", () => {
  it("approve: a reused idempotency key is an unknown outcome to re-check, not a refusal", async () => {
    const approve = vi.fn(rpc("IDEMPOTENCY_KEY_REUSED"));
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    const dialog = await openApproval();
    approveIn(dialog);
    expect(await within(dialog).findByText(/Dewee didn't confirm the outcome\. We checked again:/)).toBeTruthy();
    expect(within(dialog).getByText("Outcome unknown")).toBeTruthy();
    expect(within(dialog).queryByText(/Dewee refused this decision/)).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("approve: an agent timeout the server flags retryable is not reported as not applied", async () => {
    renderInbox({
      "exec.approval.list": () => ({ pending: [APPROVAL] }),
      "exec.approval.approve": rpc("AGENT_TIMEOUT", { retryable: true }),
    });
    const dialog = await openApproval();
    approveIn(dialog);
    expect(await within(dialog).findByText(/Dewee didn't confirm the outcome\. We checked again:/)).toBeTruthy();
    expect(within(dialog).queryByText(/didn't apply it/)).toBeNull();
  });

  it("stop: a reused idempotency key is re-checked, never 'keeps its current state'", async () => {
    const stop = vi.fn(rpc("IDEMPOTENCY_KEY_REUSED"));
    renderTask({ "native_task.get": () => TASK, "native_task.stop": stop });
    const dialog = await stopTask();
    expect(await within(dialog).findByText(/Dewee didn't confirm\. We checked again; the task now shows as: Running\./)).toBeTruthy();
    expect(within(dialog).queryByText(/keeps its current state/)).toBeNull();
    expect(within(dialog).queryByText("Blocked")).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("side-effect refusals and expired sessions", () => {
  it.each([
    ["UNAUTHORIZED", "Reason: you may not be the person who can decide it, or a workspace policy doesn't allow it."],
    ["TENANT_ACCESS_REVOKED", "Reason: your access to this workspace was removed."],
    ["REQUEST_TOO_LARGE", "Reason: Dewee couldn't take the decision as sent. The request may have changed."],
    ["NOT_IMPLEMENTED", "Reason: this Dewee server doesn't offer deciding requests from this app."],
  ])("a decision refused with %s gives its own reason", async (code, reason) => {
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": rpc(code) });
    const dialog = await openApproval();
    approveIn(dialog);
    expect(await within(dialog).findByText(new RegExp(`Dewee refused this decision\\. ${reason.replace(/[.?]/g, "\\$&")}`))).toBeTruthy();
    expect(within(dialog).getByText("Blocked")).toBeTruthy();
  });

  it("labels an expired session 'Session expired', not 'Blocked', on a decision and on a stop", async () => {
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": rpc("UNAUTHENTICATED") });
    const dialog = await openApproval();
    approveIn(dialog);
    expect(await within(dialog).findByText("Session expired")).toBeTruthy();
    expect(within(dialog).queryByText("Blocked")).toBeNull();
    cleanup();
    renderTask({ "native_task.get": () => TASK, "native_task.stop": rpc("UNAUTHENTICATED") });
    const stopDialog = await stopTask();
    expect(await within(stopDialog).findByText("Session expired")).toBeTruthy();
    expect(within(stopDialog).queryByText("Blocked")).toBeNull();
  });

  it("explains a refusal as an expired session when the transport reports it is signed out", async () => {
    const approve = vi.fn(rpc("UNAUTHORIZED"));
    const { transport } = renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    const dialog = await openApproval();
    // The session drops while the decision is sent: the same code now means "sign in again".
    vi.spyOn(transport, "state").mockReturnValue("signed-out");
    approveIn(dialog);
    expect(await within(dialog).findByText(/Dewee didn't take this decision because your session has expired/)).toBeTruthy();
    expect(within(dialog).queryByText(/Dewee refused this decision/)).toBeNull();
    expect(within(dialog).getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });
});

describe("work screens keep Try again in place while it runs", () => {
  it("inbox: the approvals list", async () => {
    const { handler, held } = failsThenHolds();
    renderInbox({ "exec.approval.list": handler });
    await expectRetryInPlace(held);
    expect(handler).toHaveBeenCalledTimes(3);
  }, 10_000);

  it("inbox: the tasks list", async () => {
    const { handler, held } = failsThenHolds();
    renderInbox({ "exec.approval.list": () => ({ pending: [] }), "native_task.list": handler });
    await expectRetryInPlace(held);
  }, 10_000);

  it("inbox: the tasks list on the Waiting tab", async () => {
    const { handler, held } = failsThenHolds();
    renderScreen(InboxScreen, {
      path: "/inbox?tab=waiting",
      handlers: { "exec.approval.list": () => ({ pending: [] }), "native_task.list": handler },
    });
    await expectRetryInPlace(held);
  }, 10_000);

  it("tasks board: the task list", async () => {
    const { handler, held } = failsThenHolds();
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": () => ({ pending: [] }), "native_task.list": handler, "teams.list": () => ({ teams: [] }) },
    });
    await expectRetryInPlace(held);
  }, 10_000);

  it("tasks board: the teams notice", async () => {
    const { handler, held } = failsThenHolds();
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": () => ({ pending: [] }), "native_task.list": NO_TASKS, "teams.list": handler },
    });
    await expectRetryInPlace(held);
  }, 10_000);

  it("task detail: the task", async () => {
    const { handler, held } = failsThenHolds();
    renderTask({ "native_task.get": handler });
    await expectRetryInPlace(held);
  }, 10_000);

  it("task detail: the run timeline", async () => {
    const { handler, held } = failsThenHolds();
    renderTask({ "native_task.get": () => ({ ...TASK, run_id: "run-1" }), "run.timeline.get": handler });
    await expectRetryInPlace(held);
  }, 10_000);
});

describe("an answered Try again leaves focus on the new content, never on the page body", () => {
  /** Focus Try again, start the held retry and wait until it is in flight. */
  async function startRetry() {
    const button = await screen.findByRole("button", { name: "Try again" }, AFTER_RETRY);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    return button;
  }

  it("task detail: the task loads, and focus moves to its title", async () => {
    const { handler, held } = failsThenHolds();
    renderTask({ "native_task.get": handler });
    const button = await startRetry();
    await act(async () => held.answer?.(TASK));
    const title = await screen.findByRole("heading", { name: "Restock report" });
    expect(button.isConnected).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(title));
  }, 10_000);

  it("task detail: focus the person moved off Try again during the retry stays where they left it", async () => {
    const { handler, held } = failsThenHolds();
    renderTask({ "native_task.get": handler });
    const button = await startRetry();
    // Like clicking empty space: focus falls to the page body while the retry is still in flight.
    act(() => button.blur());
    expect(document.activeElement).toBe(document.body);
    await act(async () => held.answer?.(TASK));
    await screen.findByRole("heading", { name: "Restock report" });
    expect(button.isConnected).toBe(false);
    // Give a focus move every chance to run before checking it did not happen.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(document.activeElement).toBe(document.body);
  }, 10_000);

  it.each([
    ["NOT_FOUND", "Task not found"],
    ["PERMISSION_DENIED", "You don't have access to this"],
  ])(
    "task detail: the read is answered with %s, and focus moves to the notice that explains it",
    async (code, text) => {
      const { handler, held } = failsThenHolds();
      renderTask({ "native_task.get": handler });
      await startRetry();
      await act(async () => held.refuse?.(new RpcError({ code, message: code })));
      const notice = (await screen.findByText(text)).closest('[role="status"], [role="alert"]');
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(document.activeElement).toBe(notice);
    },
    10_000,
  );

  it("inbox: the approvals list loads, and focus stays in the list rather than on the page body", async () => {
    const { handler, held } = failsThenHolds();
    renderInbox({ "exec.approval.list": handler });
    await startRetry();
    await act(async () => held.answer?.({ pending: [APPROVAL] }));
    expect(await screen.findByRole("button", { name: "Review" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(screen.getByRole("tabpanel").contains(document.activeElement)).toBe(true);
  }, 10_000);
});

describe("a sign-in remediation never turns an effect that may have run into 'not taken'", () => {
  it("approve: an INTERNAL carrying a reauthenticate remediation stays an unknown outcome", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "INTERNAL", message: "x", details: { remediation: { action: "reauthenticate" } } });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    const dialog = await openApproval();
    approveIn(dialog);
    expect(await within(dialog).findByText(/Dewee didn't confirm the outcome\. We checked again:/)).toBeTruthy();
    expect(within(dialog).queryByText(/session has expired/)).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });
});
