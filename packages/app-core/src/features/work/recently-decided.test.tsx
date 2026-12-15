// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { parseDecidedApproval, parseDecidedList } from "./parse";
import { renderScreen } from "./test-utils";

const NO_TASKS = () => ({ tasks: [], count: 0 });
const NO_APPROVALS = () => ({ pending: [] });
const NOW = Date.now();

/** One decided approval as a host hands it over (camelCase, epoch milliseconds). */
const decided = (over: Record<string, unknown> = {}) => ({
  id: "exec-own-1",
  rowId: "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa",
  approvalType: "exec_shell",
  commandSummary: "Send the supplier quote",
  status: "approved",
  displayState: "completed",
  decisionReason: "",
  executionOutcome: "completed",
  createdAt: NOW - 3_600_000,
  expiresAt: NOW + 3_600_000,
  resolvedAt: NOW - 60_000,
  requesterUserId: "usr-own",
  resolverUserId: "usr-admin-9",
  canDecide: false,
  ...over,
});

afterEach(cleanup);

describe("decided approval parsing", () => {
  it("keeps the server's status, display state, reason, execution outcome and decision time", () => {
    const a = parseDecidedApproval(decided({ status: "denied", displayState: "stopped", decisionReason: "Not this week" }));
    expect(a).toMatchObject({
      id: "exec-own-1",
      rowId: "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa",
      status: "denied",
      displayState: "stopped",
      decisionReason: "Not this week",
      executionOutcome: "completed",
    });
    expect(a?.followUp).toBeUndefined();
    expect(a?.resolvedAt?.getTime()).toBe(NOW - 60_000);
  });

  it("says more about an approved request only as the server's display state says it", () => {
    expect(parseDecidedApproval(decided({ displayState: "running" }))?.followUp).toBe("running");
    expect(parseDecidedApproval(decided({ displayState: "outcome_unknown" }))?.followUp).toBe("outcome_unknown");
    // An older runtime sends no display state: no guess is made.
    expect(parseDecidedApproval(decided({ displayState: "" }))?.followUp).toBeUndefined();
    expect(parseDecidedApproval(decided({ displayState: "made_up" }))?.followUp).toBeUndefined();
  });

  it("drops anything that is not decided, and never infers expiry from this device's clock", () => {
    expect(parseDecidedApproval(decided({ status: "pending", expiresAt: NOW - 1000 }))).toBeNull();
    expect(parseDecidedApproval(decided({ status: "" }))).toBeNull();
    expect(parseDecidedApproval(decided({ id: "" }))).toBeNull();
    expect(parseDecidedApproval(decided({ status: "expired", resolvedAt: 0 }))?.resolvedAt).toBeNull();
    expect(() => parseDecidedList({})).toThrow();
    expect(parseDecidedList({ decided: [decided(), decided({ status: "pending" }), null] })).toHaveLength(1);
  });
});

function renderWaiting(handlers: Record<string, unknown>, capabilities?: Record<string, string>) {
  return renderScreen(InboxScreen, {
    path: "/inbox?tab=waiting",
    handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS, ...handlers } as never,
    ...(capabilities ? { capabilities: capabilities as never } : {}),
  });
}

const section = async () => within((await screen.findByRole("heading", { name: "Recently decided" })).closest("section") as HTMLElement);

describe("recently decided in the Inbox", () => {
  it("shows an approved request with its outcome as a label and a shape, a generic decider and no raw id outside the details", async () => {
    const { request } = renderWaiting({ "exec.approval.decided": () => ({ decided: [decided()] }) });
    const s = await section();
    const item = await s.findByRole("article", { name: "Send the supplier quote" });
    const chip = within(item).getByText("Approved · done");
    // Not color alone: a shape that says it, hidden from screen readers, sits beside the label.
    expect(chip.querySelector("[aria-hidden='true']")?.textContent?.trim()).toBe("✓");
    expect(within(item).getByText(/^Decided by an admin · /)).toBeTruthy();
    expect(within(item).queryByText(/usr-admin-9/)).toBeNull();
    // The approval's id is only inside the collapsed technical details.
    const details = item.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(details).getByText("6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa")).toBeTruthy();
    const outside = Array.from(item.childNodes)
      .filter((n) => n !== details)
      .map((n) => n.textContent)
      .join(" ");
    expect(outside).not.toContain("6f1c0f4e");
    expect(outside).not.toContain("exec-own-1");
    expect(request).toHaveBeenCalledWith("exec.approval.decided", {}, expect.anything());
  });

  it("shows a denied request with the reason the decider gave", async () => {
    renderWaiting({
      "exec.approval.decided": () => ({
        decided: [decided({ status: "denied", displayState: "stopped", decisionReason: "Wait for the new price list" })],
      }),
    });
    const s = await section();
    const item = await s.findByRole("article", { name: "Send the supplier quote" });
    expect(within(item).getByText("Denied").querySelector("[aria-hidden='true']")?.textContent?.trim()).toBe("✕");
    expect(within(item).getByText("Reason: Wait for the new price list")).toBeTruthy();
  });

  it("shows an expired request by the server's word, with its expiry time and no decider", async () => {
    renderWaiting({
      "exec.approval.decided": () => ({
        decided: [decided({ status: "expired", displayState: "stopped", resolvedAt: 0, expiresAt: NOW - 120_000 })],
      }),
    });
    const s = await section();
    const item = await s.findByRole("article", { name: "Send the supplier quote" });
    expect(within(item).getByText("Expired")).toBeTruthy();
    expect(within(item).getByText(/^Ran out of time · /)).toBeTruthy();
    expect(within(item).queryByText(/Decided by an admin/)).toBeNull();
  });

  it("reads and shows nothing when the server does not serve approvals", async () => {
    const { request } = renderWaiting(
      { "exec.approval.decided": () => ({ decided: [decided()] }) },
      { tasks: "live", "team-tasks": "live", "task-stop": "live", approvals: "gated" },
    );
    expect(await screen.findByText("Nothing is waiting on others right now.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Recently decided" })).toBeNull();
    expect(request.mock.calls.some(([m]) => m === "exec.approval.decided")).toBe(false);
  });

  it("never shows another person's approval: a decider's workspace list does not feed this section", async () => {
    // A decider's workspace-wide list holds another person's request, decided with a reason.
    const someoneElse = {
      ...decided({ id: "exec-other-1", commandSummary: "Their request", status: "denied", decisionReason: "Their private reason" }),
      canDecide: true,
    };
    const { request } = renderWaiting({
      "exec.approval.list": () => ({ pending: [someoneElse] }),
      "exec.approval.decided": () => ({ decided: [] }),
    });
    const s = await section();
    expect(await s.findByText("None of your requests has been decided recently.")).toBeTruthy();
    expect(screen.queryByText("Their request")).toBeNull();
    expect(screen.queryByText(/Their private reason/)).toBeNull();
    // The section asks only for the person's own outcomes, with nothing that could widen the read.
    expect(request.mock.calls.filter(([m]) => m === "exec.approval.decided").map(([, p]) => p)).toEqual([{}]);
  });

  it("shows a loading skeleton, not an empty claim, while the read runs", async () => {
    renderWaiting({ "exec.approval.decided": () => new Promise(() => {}) });
    const s = await section();
    const heading = screen.getByRole("heading", { name: "Recently decided" });
    expect((heading.closest("section") as HTMLElement).querySelector("[aria-busy='true']")).toBeTruthy();
    expect(s.queryByText("None of your requests has been decided recently.")).toBeNull();
  });

  it("shows an error a person can retry, keeping focus on Try again while it runs", async () => {
    let fail = true;
    let release: () => void = () => {};
    renderWaiting({
      "exec.approval.decided": () => {
        if (fail) throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        return new Promise((resolve) => {
          release = () => resolve({ decided: [decided()] });
        });
      },
    });
    const s = await section();
    const retry = await s.findByRole("button", { name: "Try again" }, { timeout: 8000 });
    retry.focus();
    expect(document.activeElement).toBe(retry);
    fail = false;
    fireEvent.click(retry);
    // While the retry runs, the notice and its focused button stay in place.
    await waitFor(() => expect(document.activeElement).toBe(retry));
    release();
    expect(await s.findByRole("article", { name: "Send the supplier quote" })).toBeTruthy();
  }, 15_000);

  it("is reachable by keyboard: each item's technical details is a focusable disclosure", async () => {
    renderWaiting({
      "exec.approval.decided": () => ({ decided: [decided(), decided({ id: "exec-own-2", rowId: undefined, commandSummary: "Second" })] }),
    });
    const s = await section();
    await s.findByRole("article", { name: "Second" });
    const summaries = s.getAllByText("Technical details");
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(summary.tagName).toBe("SUMMARY");
      summary.focus();
      expect(document.activeElement).toBe(summary);
    }
    expect(s.getByRole("list", { name: "Your recently decided requests" })).toBeTruthy();
  });

  it("speaks Vietnamese", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox?tab=waiting",
      locale: "vi",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "exec.approval.decided": () => ({ decided: [decided({ status: "denied", decisionReason: "Chưa cần" })] }),
      },
    });
    const heading = await screen.findByRole("heading", { name: "Đã quyết định gần đây" });
    const s = within(heading.closest("section") as HTMLElement);
    expect(await s.findByText("Đã từ chối")).toBeTruthy();
    expect(s.getByText("Lý do: Chưa cần")).toBeTruthy();
    expect(s.getByText(/^Một quản trị viên đã quyết định · /)).toBeTruthy();
  });
});
