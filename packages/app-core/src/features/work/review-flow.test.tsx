// @vitest-environment jsdom
import { type ClientMethod, type FixtureHandler, type Locale, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import McpTaskScreen from "../../screens/mcp-task";
import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";
import { expectBlocked, renderScreen } from "./test-utils";

const TEAM = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ID = "6b1f3c2a-1d4e-4f5a-9b8c-7d6e5f4a3b2c";
const KEY = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const task = (status = "in_review") => ({ id: ID, team_id: TEAM, identifier: "T-140", subject: "Weekly report", status });

function renderTeamTask(
  handlers: Partial<Record<ClientMethod, FixtureHandler>>,
  locale: Locale = "en",
  teamTasks: "live" | "gated" = "live",
) {
  return renderScreen(McpTaskScreen, {
    path: `/tasks/${ID}?team=${TEAM}`,
    pattern: "/tasks/:taskId",
    capabilities: { tasks: "live", "team-tasks": teamTasks },
    handlers,
    locale,
  });
}

async function open(kind: "Approve" | "Reject") {
  const opener = await screen.findByRole("button", { name: `${kind} task` });
  opener.focus();
  fireEvent.click(opener);
  return screen.findByRole("dialog", { name: `${kind} this task?` });
}

const confirm = (dialog: HTMLElement, kind: "Approve" | "Reject") =>
  fireEvent.click(within(dialog).getByRole("button", { name: `${kind} task` }));

afterEach(cleanup);

describe("team task review", () => {
  it("sends one keyed approval with its comment, and shows it approved only once Dewee answers", async () => {
    let now = task();
    let answer!: (v: unknown) => void;
    const approve = vi.fn((_params: unknown) => new Promise((r) => (answer = r)));
    renderTeamTask({ "teams.tasks.get": () => ({ task: now }), "teams.tasks.approve": approve });
    const dialog = await open("Approve");
    expect(within(dialog).getByText(/“Weekly report” leaves review/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Comment (optional)"), { target: { value: "  Looks good " } });
    const send = within(dialog).getByRole("button", { name: "Approve task" });
    act(() => {
      send.click();
      send.click();
    });
    expect(await within(dialog).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    expect(within(dialog).queryByText("You approved this task.")).toBeNull();
    now = task("completed");
    await act(async () => answer({ reviewed: true, task: now }));
    expect(await within(dialog).findByText("You approved this task.")).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]?.[0]).toEqual({ teamId: TEAM, taskId: ID, comment: "Looks good", idempotencyKey: KEY });
    // Out of review: the controls are gone, and focus goes to the task's title.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("button", { name: "Approve task" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Weekly report" }));
  });

  it("rejects with an optional reason, left out when empty", async () => {
    let now = task();
    const reject = vi.fn((_params: unknown) => {
      now = task("cancelled");
      return { reviewed: true, task: now };
    });
    renderTeamTask({ "teams.tasks.get": () => ({ task: now }), "teams.tasks.reject": reject });
    const dialog = await open("Reject");
    fireEvent.change(within(dialog).getByLabelText("Reason (optional)"), { target: { value: "   " } });
    confirm(dialog, "Reject");
    expect(await within(dialog).findByText("You rejected this task.")).toBeTruthy();
    expect(reject.mock.calls[0]?.[0]).toEqual({ teamId: TEAM, taskId: ID, idempotencyKey: KEY });
  });

  it("holds text over 2,000 characters, counted once trimmed and by character", async () => {
    const reject = vi.fn(() => ({ reviewed: true, task: task("cancelled") }));
    const { request } = renderTeamTask({ "teams.tasks.get": () => ({ task: task() }), "teams.tasks.reject": reject });
    const dialog = await open("Reject");
    const field = within(dialog).getByLabelText("Reason (optional)");
    fireEvent.change(field, { target: { value: "x".repeat(2001) } });
    expectBlocked(within(dialog).getByRole("button", { name: "Reject task" }), /2.?000 characters or fewer/, request);
    fireEvent.change(field, { target: { value: ` ${"\u{1f600}".repeat(2000)} ` } });
    confirm(dialog, "Reject");
    await waitFor(() => expect(reject).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["state_changed", /left review before your decision arrived/],
    ["retry_budget_exhausted", /has no retries left/],
    ["something_new", /no longer takes a review/],
  ])("shows a closed review with its reason and the returned task: %s", async (reason, words) => {
    let now = task();
    const approve = vi.fn(() => {
      now = task("completed");
      throw new RpcError({
        code: "FAILED_PRECONDITION",
        message: "closed",
        details: { relayCode: "action_closed", reason, task: task("cancelled") },
      });
    });
    renderTeamTask({ "teams.tasks.get": () => ({ task: now }), "teams.tasks.approve": approve });
    const dialog = await open("Approve");
    confirm(dialog, "Approve");
    expect(await within(dialog).findByText(words)).toBeTruthy();
    expect(within(dialog).getByText(/It now shows as: Stopped/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Decide again…" })).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("re-reads the task after an unknown outcome, and decides again only by a new confirmation with a new key", async () => {
    const keys: string[] = [];
    const get = vi.fn(() => ({ task: task() }));
    const approve = vi.fn((params: unknown) => {
      keys.push((params as { idempotencyKey: string }).idempotencyKey);
      if (keys.length === 1) throw new Error("socket closed");
      return { reviewed: true, task: task("completed") };
    });
    renderTeamTask({ "teams.tasks.get": get, "teams.tasks.approve": approve });
    const dialog = await open("Approve");
    const reads = get.mock.calls.length;
    confirm(dialog, "Approve");
    expect(await within(dialog).findByText(/the task now shows as: Review/)).toBeTruthy();
    expect(get.mock.calls.length).toBeGreaterThan(reads);
    fireEvent.click(within(dialog).getByRole("button", { name: "Decide again…" }));
    expect(approve).toHaveBeenCalledTimes(1);
    confirm(dialog, "Approve");
    expect(await within(dialog).findByText("You approved this task.")).toBeTruthy();
    expect(keys[1]).toEqual(KEY);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("offers no second decision when the re-read shows the task left review, or fails", async () => {
    let read: () => unknown = () => ({ task: task() });
    const approve = vi.fn(() => {
      read = () => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "bad" });
      };
      // The answer is not the decision's own result, so it confirms nothing.
      return { reviewed: false, task: task("cancelled") };
    });
    renderTeamTask({ "teams.tasks.get": () => read(), "teams.tasks.approve": approve });
    const dialog = await open("Approve");
    confirm(dialog, "Approve");
    const again = await within(dialog).findByRole("button", { name: "Check again" });
    expect(within(dialog).queryByRole("button", { name: "Decide again…" })).toBeNull();
    read = () => ({ task: task("cancelled") });
    fireEvent.click(again);
    expect(await within(dialog).findByText(/the task now shows as: Stopped/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Decide again…" })).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("says a refusal needs team management, and that a held decision was not sent", async () => {
    const answers = [
      new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "", retryable: true }),
      new RpcError({ code: "UNAUTHORIZED", message: "no" }),
    ];
    renderTeamTask({
      "teams.tasks.get": () => ({ task: task() }),
      "teams.tasks.reject": () => {
        throw answers.shift();
      },
    });
    const dialog = await open("Reject");
    confirm(dialog, "Reject");
    expect(await within(dialog).findByText(/so nothing was decided/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Decide again…" }));
    confirm(dialog, "Reject");
    expect(await within(dialog).findByText(/needs team management/)).toBeTruthy();
  });

  it("lets refused text be changed and sent as a new decision", async () => {
    const sent: { reason?: string; idempotencyKey: string }[] = [];
    renderTeamTask({
      "teams.tasks.get": () => ({ task: task() }),
      "teams.tasks.reject": (params) => {
        sent.push(params as (typeof sent)[number]);
        if (sent.length === 1) throw new RpcError({ code: "INVALID_REQUEST", message: "bad" });
        return { reviewed: true, task: task("cancelled") };
      },
    });
    const dialog = await open("Reject");
    fireEvent.change(within(dialog).getByLabelText("Reason (optional)"), { target: { value: "Wrong figures" } });
    confirm(dialog, "Reject");
    expect(await within(dialog).findByText(/Shorten or remove the text/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Decide again…" }));
    const field = within(dialog).getByLabelText<HTMLTextAreaElement>("Reason (optional)");
    expect(field.value).toBe("Wrong figures");
    fireEvent.change(field, { target: { value: "Wrong" } });
    confirm(dialog, "Reject");
    expect(await within(dialog).findByText("You rejected this task.")).toBeTruthy();
    expect(sent.map((s) => s.reason)).toEqual(["Wrong figures", "Wrong"]);
    expect(sent[1]?.idempotencyKey).not.toBe(sent[0]?.idempotencyKey);
  });

  it("brings back refused text when its answer is first seen on reopening", async () => {
    let refuse!: (e: unknown) => void;
    renderTeamTask({
      "teams.tasks.get": () => ({ task: task() }),
      "teams.tasks.reject": () => new Promise((_, reject) => (refuse = reject)),
    });
    const dialog = await open("Reject");
    fireEvent.change(within(dialog).getByLabelText("Reason (optional)"), { target: { value: "Wrong figures" } });
    confirm(dialog, "Reject");
    await within(dialog).findByText("Waiting for Dewee to confirm…");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await act(async () => refuse(new RpcError({ code: "INVALID_REQUEST", message: "bad" })));
    const reopened = await open("Reject");
    fireEvent.click(await within(reopened).findByRole("button", { name: "Decide again…" }));
    expect(within(reopened).getByLabelText<HTMLTextAreaElement>("Reason (optional)").value).toBe("Wrong figures");
  });

  it("names an earlier approval as one, waiting and answered, when Reject is opened after it", async () => {
    let answer!: (v: unknown) => void;
    renderTeamTask({
      "teams.tasks.get": () => ({ task: task() }),
      "teams.tasks.approve": () => new Promise((r) => (answer = r)),
    });
    const dialog = await open("Approve");
    confirm(dialog, "Approve");
    await within(dialog).findByText("Waiting for Dewee to confirm…");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject task" }));
    const other = await screen.findByRole("dialog", { name: "Approve this task?" });
    expect(within(other).getByText("Waiting for Dewee to confirm…")).toBeTruthy();
    await act(async () => answer({ reviewed: true, task: task("completed") }));
    expect(await within(other).findByText("You approved this task.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Approve this task?" })).toBe(other);
    expect(within(other).getByRole("heading", { name: "Approve this task?" })).toBeTruthy();
    expect(screen.queryByText("Reject this task?")).toBeNull();
  });

  it.each(["pending", "in_progress", "completed", "blocked", "cancelled"])("offers no review of a %s task", async (status) => {
    renderTeamTask({ "teams.tasks.get": () => ({ task: task(status) }) });
    expect(await screen.findByRole("heading", { name: "Weekly report" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve task" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject task" })).toBeNull();
  });

  it("offers no review while team tasks are not live", async () => {
    renderTeamTask({ "teams.tasks.get": () => ({ task: task() }) }, "en", "gated");
    expect(await screen.findByText("Team tasks aren't available to you")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve task" })).toBeNull();
  });

  it("is offered in Vietnamese", async () => {
    renderTeamTask({ "teams.tasks.get": () => ({ task: task() }) }, "vi");
    fireEvent.click(await screen.findByRole("button", { name: "Từ chối công việc" }));
    expect(await screen.findByRole("dialog", { name: "Từ chối công việc này?" })).toBeTruthy();
  });
});
