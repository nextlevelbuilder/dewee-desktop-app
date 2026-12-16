// @vitest-environment jsdom
import { ClientError, type ClientMethod, type FixtureHandler, mapApprovalList, type RequestOptions, RpcError } from "@dewee/core";
import { onlineManager, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import InboxScreen from "../../screens/inbox";
import { LOAD_TIMEOUT_MS } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import { expectBlocked, renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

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
  commandHash: "sha256:quote-142",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderInbox(handlers: Partial<Record<ClientMethod, FixtureHandler>>, path = "/inbox") {
  return renderScreen(InboxScreen, { path, handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), ...handlers } });
}

async function openApproval() {
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  return screen.findByRole("dialog", { name: "Dewee approval" });
}

function approveOnce() {
  fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
  fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  // Holds are kept on the device; each test starts without them.
  window.localStorage.clear();
});

describe("approval detail for deciders and requesters", () => {
  it("shows a request this person may not decide read only, with no decision control", async () => {
    const approve = vi.fn();
    const deny = vi.fn();
    renderInbox({
      "exec.approval.list": () => ({
        pending: [
          {
            ...APPROVAL,
            canDecide: false,
            requestReason: "The supplier asked for a quote today",
            expectedEffects: "Emails quote 142 to the supplier",
            requesterUserId: "user-7",
          },
        ],
      }),
      "exec.approval.approve": approve,
      "exec.approval.deny": deny,
    });
    const dialog = await openApproval();
    expect(within(dialog).getByText("Waiting for a decision")).toBeTruthy();
    // No outcome is read for a requester, so the detail never promises one.
    expect(within(dialog).getByText(/leaves this list once it's decided or expires/)).toBeTruthy();
    expect(within(dialog).queryByText(/see the outcome/)).toBeNull();
    // What the agent said it needs and changes, and who asked, as the person reads them.
    expect(within(dialog).getByText("The supplier asked for a quote today")).toBeTruthy();
    expect(within(dialog).getByText("Emails quote 142 to the supplier")).toBeTruthy();
    // The effects are the agent's own claim, and labelled so.
    expect(within(dialog).getByText("What the agent says it changes")).toBeTruthy();
    // The requester is this person, named once as "You" and not again by raw id.
    expect(within(dialog).getByText("You")).toBeTruthy();
    expect(within(dialog).getAllByText("Requested by")).toHaveLength(1);
    expect(within(dialog).queryByText("user-7")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Approve once…" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Deny…" })).toBeNull();
    expect(approve).not.toHaveBeenCalled();
    expect(deny).not.toHaveBeenCalled();
  });

  it("names a decider's requester once, by a copyable id under Technical details", async () => {
    renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, requesterUserId: "user-7" }] }) });
    const dialog = await openApproval();
    expect(within(dialog).getAllByText("Requested by")).toHaveLength(1);
    expect(within(dialog).getByText("user-7")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Copy Requested by" })).toBeTruthy();
    expect(within(dialog).queryByText("You")).toBeNull();
  });

  it("says the server expired a request, whatever this device's clock says", async () => {
    // An expired request is not listed under Needs me; its review link still explains it.
    renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, expired: true }] }) }, "/inbox?review=apv-1");
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    expect(within(dialog).getAllByText("expired").length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("button", { name: "Approve once…" }).getAttribute("aria-disabled")).toBe("true");
  });

  it.each([
    ["already_decided", "It was already decided."],
    ["command_changed", "The command changed after you reviewed it. Check it again before deciding."],
    ["expired", "It expired before your decision arrived."],
    ["approval_run_not_waiting", "The workflow run it belonged to was cancelled or has already finished, so the request was withdrawn."],
  ])("explains a conflict (%s) and re-reads the list, never resending", async (reason, text) => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const approve = vi.fn(() => {
      throw new RpcError({ code: "FAILED_PRECONDITION", message: "", details: { relayCode: "approval_conflict", reason } });
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(text, { exact: false })).toBeTruthy();
    expect(screen.getByText("Stale")).toBeTruthy();
    expect(screen.queryByText(/couldn't record this decision/)).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1));
  });

  it.each([
    {
      locale: "en" as const,
      labels: {
        review: "Review",
        dialog: "Dewee approval",
        approve: "Approve once…",
        confirm: "Approve and run once",
        again: "Review again",
      },
      deny: { open: "Deny…", reason: "Reason (required)", send: "Deny request", done: "Denied" },
      chip: "Blocked",
      why: "Reason: Dewee didn't accept this decision for this request. Sending it again won't change that.",
      next: "Another workspace owner or admin may need to approve it, or the agent may need to ask for it again. You can still deny it.",
      held: "Dewee didn't accept approving this request, so this app won't send it again. You can still deny it.",
      notRecorded: /couldn't record this decision|Try again/,
    },
    {
      locale: "vi" as const,
      labels: {
        review: "Xem xét",
        dialog: "Phê duyệt Dewee",
        approve: "Duyệt một lần…",
        confirm: "Duyệt và chạy một lần",
        again: "Xem xét lại",
      },
      deny: { open: "Từ chối…", reason: "Lý do (bắt buộc)", send: "Từ chối yêu cầu", done: "Đã từ chối" },
      chip: "Bị chặn",
      why: "Lý do: Dewee không chấp nhận quyết định này cho yêu cầu này. Gửi lại cũng sẽ không thay đổi kết quả.",
      next: "Có thể cần một chủ sở hữu hoặc quản trị viên khác của không gian làm việc duyệt, hoặc agent cần gửi lại yêu cầu. Bạn vẫn có thể từ chối.",
      held: "Dewee không chấp nhận việc duyệt yêu cầu này nên ứng dụng này sẽ không gửi lại. Bạn vẫn có thể từ chối.",
      notRecorded: /chưa ghi nhận được|Hãy thử lại/,
    },
  ])(
    "explains an approve Dewee refused (not_accepted) on a request still waiting, never inviting a retry ($locale)",
    async ({ locale, labels, deny: d, chip, why, next, held, notRecorded }) => {
      const list = vi.fn(() => ({ pending: [APPROVAL] }));
      const approve = vi.fn(() => {
        throw new RpcError({
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relayCode: "approval_conflict", reason: "not_accepted" },
        });
      });
      const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
      const { request } = renderScreen(InboxScreen, {
        path: "/inbox",
        locale,
        handlers: {
          "native_task.list": () => ({ tasks: [], count: 0 }),
          "exec.approval.list": list,
          "exec.approval.approve": approve,
          "exec.approval.deny": deny,
        },
      });
      fireEvent.click(await screen.findByRole("button", { name: labels.review }));
      await screen.findByRole("dialog", { name: labels.dialog });
      fireEvent.click(screen.getByRole("button", { name: labels.approve }));
      fireEvent.click(screen.getByRole("button", { name: labels.confirm }));
      expect(await screen.findByText(why, { exact: false })).toBeTruthy();
      expect(screen.getByText(next, { exact: false })).toBeTruthy();
      expect(screen.getByText(chip)).toBeTruthy();
      expect(screen.queryByText(notRecorded)).toBeNull();
      expect(approve).toHaveBeenCalledTimes(1);
      // Review again offers Deny only: the same approve would be refused again.
      fireEvent.click(await screen.findByRole("button", { name: labels.again }));
      expectBlocked(screen.getByRole("button", { name: labels.approve }), held, request);
      expect(screen.queryByRole("button", { name: labels.confirm })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: d.open }));
      fireEvent.change(screen.getByLabelText(d.reason), { target: { value: "Not this draft" } });
      fireEvent.click(screen.getByRole("button", { name: d.send }));
      expect(await screen.findByText(d.done)).toBeTruthy();
      expect(deny).toHaveBeenCalledTimes(1);
      expect(approve).toHaveBeenCalledTimes(1);
    },
  );

  it("explains a conflict with no reason this app knows (an older server, or a newer code) as refused, never 'try again'", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "FAILED_PRECONDITION", message: "", details: { relayCode: "approval_conflict" } });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/Dewee didn't accept this decision for this request/)).toBeTruthy();
    expect(screen.getByText("Blocked")).toBeTruthy();
    expect(screen.queryByText(/couldn't record this decision|Try again/)).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "not_accepted", details: { relayCode: "approval_conflict", reason: "not_accepted" } },
    { name: "no known reason", details: { relayCode: "approval_conflict" } },
  ])("explains a refused approve on a request the re-check no longer shows as out of date ($name)", async ({ details }) => {
    let pending = [APPROVAL];
    const approve = vi.fn(() => {
      pending = [];
      throw new RpcError({ code: "FAILED_PRECONDITION", message: "", details });
    });
    renderInbox({ "exec.approval.list": () => ({ pending }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/can't find this request for you any more/)).toBeTruthy();
    expect(screen.getByText("Stale")).toBeTruthy();
    expect(screen.queryByText("Blocked")).toBeNull();
    expect(screen.queryByText(/You can still deny it/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Review again" })).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("does not offer Deny as the next step after a refused deny", async () => {
    const deny = vi.fn(() => {
      throw new RpcError({ code: "FAILED_PRECONDITION", message: "", details: { relayCode: "approval_conflict", reason: "not_accepted" } });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.deny": deny });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "Wrong supplier" } });
    fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
    expect(await screen.findByText(/Dewee didn't accept this decision for this request/)).toBeTruthy();
    expect(screen.getByText(/Check the request again before deciding/)).toBeTruthy();
    expect(screen.queryByText(/You can still deny it/)).toBeNull();
    expect(screen.queryByText(/couldn't record this decision|Try again/)).toBeNull();
    expect(deny).toHaveBeenCalledTimes(1);
  });

  it("shows the changed command on Review again, and decides on its new hash", async () => {
    const changed = { ...APPROVAL, command: "python send_quote.py --quote 143", commandHash: "sha256:quote-143" };
    let current = APPROVAL;
    const approve = vi.fn((params: unknown) => {
      if ((params as { commandHash: string }).commandHash === APPROVAL.commandHash) {
        current = changed;
        throw new RpcError({
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relayCode: "approval_conflict", reason: "command_changed" },
        });
      }
      return { resolved: true, approval: { ...changed, status: "approved" } };
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [current] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    fireEvent.click(await screen.findByRole("button", { name: "Review again" }));
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    expect(await within(dialog).findByText(changed.command, { exact: false })).toBeTruthy();
    approveOnce();
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
    expect(approve.mock.calls.map(([p]) => (p as { commandHash: string }).commandHash)).toEqual([
      APPROVAL.commandHash,
      changed.commandHash,
    ]);
  });

  it("blocks only the refused command after a not_accepted approve: a changed command can be approved", async () => {
    const changed = { ...APPROVAL, command: "python send_quote.py --quote 143", commandHash: "sha256:quote-143" };
    let current = APPROVAL;
    const approve = vi.fn((params: unknown) => {
      if ((params as { commandHash: string }).commandHash === APPROVAL.commandHash) {
        current = changed;
        throw new RpcError({
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relayCode: "approval_conflict", reason: "not_accepted" },
        });
      }
      return { resolved: true, approval: { ...changed, status: "approved" } };
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [current] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/Dewee didn't accept this decision for this request/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Review again" }));
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    expect(await within(dialog).findByText(changed.command, { exact: false })).toBeTruthy();
    expect(screen.queryByText(/so this app won't send it again/)).toBeNull();
    approveOnce();
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
    expect(approve.mock.calls.map(([p]) => (p as { commandHash: string }).commandHash)).toEqual([
      APPROVAL.commandHash,
      changed.commandHash,
    ]);
  });

  it("says authority was taken away when the server refuses a decider's decision", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "PERMISSION_DENIED", message: "", details: { relayCode: "workspace_approvals_forbidden" } });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText("Blocked")).toBeTruthy();
    expect(screen.getByText(/you may not be the person who can decide it/)).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("sends a new key for each confirmed decision", async () => {
    const keys: string[] = [];
    const approve = vi.fn((params: unknown) => {
      keys.push((params as { idempotencyKey: string }).idempotencyKey);
      throw new RpcError({ code: "UNAVAILABLE", message: "", retryable: true });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    fireEvent.click(await screen.findByRole("button", { name: "Review again" }));
    approveOnce();
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("approval decision flow", () => {
  it("shows pending until the server confirms, never optimistically", async () => {
    let pending = [APPROVAL];
    const answer = deferred<unknown>();
    const approve = vi.fn((params: unknown) => {
      expect(params).toEqual({ id: "apv-1", commandHash: "sha256:quote-142", idempotencyKey: expect.stringMatching(UUID) });
      return answer.promise;
    });
    renderInbox({ "exec.approval.list": () => ({ pending }), "exec.approval.approve": approve });
    await openApproval();
    expect(screen.getByText(APPROVAL.command)).toBeTruthy();
    expect(screen.getByText("Sends outside the workspace")).toBeTruthy();
    approveOnce();
    // Pending shows in the trusted dialog and on the inbox card behind it.
    expect(await within(screen.getByRole("dialog")).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    expect(screen.getAllByText("Waiting for Dewee to confirm…")).toHaveLength(2);
    expect(screen.queryByText("Approved · runs once")).toBeNull();
    pending = [];
    await act(async () => answer.resolve({ resolved: true, decision: "allow-once" }));
    expect(await screen.findByText("Approved · runs once")).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("sends one request when confirm is clicked twice before re-rendering", async () => {
    const approve = vi.fn(() => deferred<unknown>().promise);
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    const confirm = screen.getByRole("button", { name: "Approve and run once" });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await screen.findAllByText("Waiting for Dewee to confirm…");
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("keeps deny reachable with an 'add a reason' hint until a reason is given", async () => {
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    const { request } = renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.deny": deny });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    const confirm = screen.getByRole("button", { name: "Deny request" });
    expectBlocked(confirm, "Add a reason to deny this request.", request);
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "   " } });
    expectBlocked(confirm, "Add a reason to deny this request.", request);
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "  Use the other supplier  " } });
    expect(confirm.getAttribute("aria-disabled")).toBeNull();
    expect(screen.queryByText("Add a reason to deny this request.")).toBeNull();
    fireEvent.click(confirm);
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledWith(
      { id: "apv-1", commandHash: "sha256:quote-142", idempotencyKey: expect.stringMatching(UUID), reason: "Use the other supplier" },
      expect.any(Function),
      {},
    );
  });

  it("holds a deny reason longer than the server takes in the form, and sends one at the limit", async () => {
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    const { request } = renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.deny": deny });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    const field = screen.getByLabelText("Reason (required)");
    expect(field.getAttribute("maxlength")).toBe("1000");
    const confirm = screen.getByRole("button", { name: "Deny request" });
    fireEvent.change(field, { target: { value: `  ${"x".repeat(1001)}  ` } });
    expectBlocked(confirm, "Shorten the reason to 1000 characters or fewer.", request);
    expect(deny).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: `  ${"x".repeat(1000)}  ` } });
    expect(confirm.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(confirm);
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledTimes(1);
  });

  it("reconciles an unknown outcome by refetching, without resending", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const approve = vi.fn(() => {
      throw new Error("socket closed");
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    const listCalls = list.mock.calls.length;
    approveOnce();
    expect(await screen.findByText(/it is still waiting for a decision/)).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(list.mock.calls.length).toBeGreaterThan(listCalls);
  });

  it("says so when the re-check also fails, and only re-checks on request", async () => {
    let listFails = false;
    const list = vi.fn(() => {
      if (listFails) throw new Error("offline");
      return { pending: [APPROVAL] };
    });
    const approve = vi.fn(() => {
      listFails = true;
      throw new Error("socket closed");
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/couldn't re-check yet/, undefined, { timeout: 4000 })).toBeTruthy();
    const calls = list.mock.calls.length;
    listFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/it is still waiting for a decision/)).toBeTruthy();
    expect(list.mock.calls.length).toBeGreaterThan(calls);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("asks for a fresh answer when a person checks the outcome again", async () => {
    let listFails = false;
    const list = vi.fn((_params: unknown, _emit: unknown, _options?: RequestOptions) => {
      if (listFails) throw new Error("offline");
      return { pending: [APPROVAL] };
    });
    const approve = vi.fn(() => {
      listFails = true;
      throw new Error("socket closed");
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/couldn't re-check yet/, undefined, { timeout: 4000 })).toBeTruthy();
    const calls = list.mock.calls.length;
    listFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(calls));
    expect(list.mock.calls[calls]?.[2]).toMatchObject({ fresh: true });
    // The screen's own first read is not a person's press.
    expect(list.mock.calls[0]?.[2]?.fresh).toBeUndefined();
  });
  it("offers to review again only after a busy server is re-checked", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "UNAVAILABLE", message: "busy", retryable: true });
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/Dewee was busy and didn't apply it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review again" }));
    expect(screen.getByRole("button", { name: "Approve once…" })).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("never queues a decision while offline or replays it on reconnect", async () => {
    const approve = vi.fn(() => {
      throw new Error("network down");
    });
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve });
    await openApproval();
    act(() => onlineManager.setOnline(false));
    approveOnce();
    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByText(/it is still waiting for a decision/)).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("explains a server refusal", async () => {
    renderInbox({
      "exec.approval.list": () => ({ pending: [APPROVAL] }),
      "exec.approval.approve": () => {
        throw new RpcError({ code: "UNAUTHORIZED", message: "no" });
      },
    });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/Dewee refused this decision/)).toBeTruthy();
  });

  it("says an approval held while the workspace is being confirmed was paused and never sent", async () => {
    renderInbox({
      "exec.approval.list": () => ({ pending: [APPROVAL] }),
      // What the app's transport wrapper throws while the active workspace is unconfirmed.
      "exec.approval.approve": () => {
        throw new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "", retryable: true });
      },
    });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/Changes are paused while Dewee confirms which workspace is active/)).toBeTruthy();
    expect(screen.getByText("Paused")).toBeTruthy();
    expect(screen.queryByText("Outcome unknown")).toBeNull();
    // Still waiting, so it can be decided again once the workspace is confirmed.
    expect(await screen.findByRole("button", { name: "Review again" })).toBeTruthy();
  });

  it("lets the person still deny after a refused approval, and a reopened review starts fresh", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "UNAUTHORIZED", message: "no" });
    });
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve, "exec.approval.deny": deny });
    await openApproval();
    approveOnce();
    await screen.findByText(/Dewee refused this decision/);
    expect(await screen.findByRole("button", { name: "Review again" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
    // The refusal was shown: reopening starts a new review instead of bringing it back.
    await openApproval();
    expect(screen.queryByText(/Dewee refused this decision/)).toBeNull();
    // Cancelling the fresh review sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await openApproval();
    expect(screen.queryByText(/Dewee refused this decision/)).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "Not this supplier" } });
    fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "an unknown outcome", error: () => new Error("socket closed"), text: /Dewee didn't confirm the outcome/ },
    {
      name: "an earlier attempt that may not have finished",
      error: () => new RpcError({ code: "FAILED_PRECONDITION", message: "earlier attempt" }),
      text: /an earlier attempt of this request may not have finished/,
    },
  ])("keeps $name through reopening, read again and never resent", async ({ error, text }) => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const approve = vi.fn(() => {
      throw error();
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(text)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
    for (let i = 0; i < 2; i++) {
      const reads = list.mock.calls.length;
      const dialog = await openApproval();
      // Not a fresh review: the earlier answer is shown, on a list read when the review opened.
      expect(within(dialog).getByText(text)).toBeTruthy();
      expect(list.mock.calls.length).toBeGreaterThan(reads);
      expect(within(dialog).queryByRole("button", { name: "Approve once…" })).toBeNull();
      fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
    }
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "a relayed conflict",
      error: () =>
        new RpcError({
          code: "FAILED_PRECONDITION",
          message: "",
          details: { relayCode: "approval_conflict", reason: "approval_prior_outcome_unknown" },
        }),
    },
    { name: "a bare precondition", error: () => new RpcError({ code: "FAILED_PRECONDITION", message: "earlier attempt" }) },
  ])("offers only Deny after an earlier attempt may have run ($name)", async ({ error }) => {
    const approve = vi.fn(() => {
      throw error();
    });
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    const { request } = renderInbox({
      "exec.approval.list": () => ({ pending: [APPROVAL] }),
      "exec.approval.approve": approve,
      "exec.approval.deny": deny,
    });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/This app won't approve it again/)).toBeTruthy();
    expect(screen.queryByText(/approving it again/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Review again" }));
    const approveButton = screen.getByRole("button", { name: "Approve once…" });
    expectBlocked(
      approveButton,
      "An earlier attempt of this request may already have run, so this app won't approve it again. You can still deny it.",
      request,
    );
    expect(screen.queryByRole("button", { name: "Approve and run once" })).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "It may have run already" } });
    fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("keeps offering only Deny after a reload and a workspace switch and back, for that person and workspace only", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({
        code: "FAILED_PRECONDITION",
        message: "",
        details: { relayCode: "approval_conflict", reason: "approval_prior_outcome_unknown" },
      });
    });
    const handlers = { "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.approve": approve };
    const HELD = "An earlier attempt of this request may already have run, so this app won't approve it again. You can still deny it.";
    useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE);
    renderInbox(handlers);
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/This app won't approve it again/)).toBeTruthy();
    // A reload: a new app, nothing of the earlier answer in memory.
    cleanup();
    const reloaded = renderInbox(handlers);
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), HELD, reloaded.request);
    // Another workspace, then another person, never inherit the hold.
    for (const [user, workspace] of [
      [WORK_TEST_USER, { id: "ws-other", name: "Other" }],
      [{ id: "u-other", name: "Minh" }, WORK_TEST_WORKSPACE],
    ] as const) {
      cleanup();
      useSession.getState().setSession(user, workspace);
      renderInbox(handlers);
      await openApproval();
      expect(screen.getByRole("button", { name: "Approve once…" }).getAttribute("aria-disabled")).not.toBe("true");
    }
    // Back in the first workspace as the first person, it is still held.
    cleanup();
    useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE);
    const back = renderInbox(handlers);
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), HELD, back.request);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("reads the request again when its review is reopened, and explains one decided meanwhile", async () => {
    let pending = [APPROVAL];
    renderInbox({ "exec.approval.list": () => ({ pending }) });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // Decided elsewhere while the review was closed: the list on screen still shows it.
    pending = [];
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "This request is no longer waiting" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
  });

  it("says it is offline instead of opening a review from the cached list", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    renderInbox({ "exec.approval.list": list });
    const review = await screen.findByRole("button", { name: "Review" });
    act(() => onlineManager.setOnline(false));
    fireEvent.click(review);
    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Recovery: back online, the request is read and the review opens.
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    expect(screen.queryByText(/You're offline/)).toBeNull();
  });

  it("explains a request that was already decided or expired: not found, and gone from the re-checked list", async () => {
    let pending = [APPROVAL];
    renderInbox({
      "exec.approval.list": () => ({ pending }),
      "exec.approval.approve": () => {
        pending = [];
        throw new RpcError({ code: "NOT_FOUND", message: "gone" });
      },
    });
    await openApproval();
    approveOnce();
    expect(await screen.findByText(/can't find this request for you any more/)).toBeTruthy();
    expect(screen.getByText("Stale")).toBeTruthy();
    expect(screen.queryByText(/couldn't record this decision/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Review again" })).toBeNull();
  });

  it.each([
    {
      locale: "en" as const,
      labels: {
        review: "Review",
        dialog: "Dewee approval",
        approve: "Approve once…",
        confirm: "Approve and run once",
        again: "Review again",
      },
      chip: "Not recorded",
      copy: "Dewee couldn't record this decision. Nothing was decided and the request is still waiting. Try again.",
    },
    {
      locale: "vi" as const,
      labels: {
        review: "Xem xét",
        dialog: "Phê duyệt Dewee",
        approve: "Duyệt một lần…",
        confirm: "Duyệt và chạy một lần",
        again: "Xem xét lại",
      },
      chip: "Chưa ghi nhận",
      copy: "Dewee chưa ghi nhận được quyết định này. Chưa có gì được quyết định và yêu cầu vẫn đang chờ. Hãy thử lại.",
    },
  ])(
    "says a not-found decision on a request still waiting was not recorded, never stale ($locale)",
    async ({ locale, labels, chip, copy }) => {
      const list = vi.fn(() => ({ pending: [APPROVAL] }));
      const approve = vi.fn(() => {
        throw new RpcError({ code: "NOT_FOUND", message: "not found" });
      });
      renderScreen(InboxScreen, {
        path: "/inbox",
        locale,
        handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), "exec.approval.list": list, "exec.approval.approve": approve },
      });
      fireEvent.click(await screen.findByRole("button", { name: labels.review }));
      await screen.findByRole("dialog", { name: labels.dialog });
      fireEvent.click(screen.getByRole("button", { name: labels.approve }));
      fireEvent.click(screen.getByRole("button", { name: labels.confirm }));
      expect(await screen.findByText(copy)).toBeTruthy();
      expect(screen.getByText(chip)).toBeTruthy();
      expect(screen.queryByText(/can't find this request|không còn tìm thấy/)).toBeNull();
      expect(screen.queryByText(/^(Stale|Quá hạn xử lý)$/)).toBeNull();
      expect(approve).toHaveBeenCalledTimes(1);
      // Review again opens the same request to decide afresh; nothing is resent for the person.
      fireEvent.click(screen.getByRole("button", { name: labels.again }));
      expect(await screen.findByRole("button", { name: labels.approve })).toBeTruthy();
      expect(approve).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps approve focusable with the reason when the full command is hidden", async () => {
    const { request } = renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, command: "", approveAllowed: false }] }) });
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), /can't show the full command/, request);
    expect(screen.queryByRole("button", { name: "Approve and run once" })).toBeNull();
    expect((screen.getByRole("button", { name: "Deny…" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBeNull();
  });

  it("gives a reason when the server does not allow approving here", async () => {
    const { request } = renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, approveAllowed: false }] }) });
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), /doesn't allow approving this request/, request);
  });

  it("switches to the expired state when the request expires during the confirm step", async () => {
    const approve = vi.fn(() => ({ resolved: true, decision: "allow-once" }));
    renderInbox({
      "exec.approval.list": () => ({ pending: [{ ...APPROVAL, expiresAt: Date.now() + 1500 }] }),
      "exec.approval.approve": approve,
    });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    expect(screen.getByRole("button", { name: "Approve and run once" })).toBeTruthy();
    expect(await screen.findByText("This request expired. Ask the agent to try again.", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve and run once" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), "Expired requests can't be approved.");
    expect(approve).not.toHaveBeenCalled();
  });

  it("blocks approving an expired request, with the reason", async () => {
    renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, expiresAt: Date.now() - 1000 }] }) }, "/inbox?review=apv-1");
    await screen.findByRole("dialog", { name: "Dewee approval" });
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), "Expired requests can't be approved.");
  });

  it("shows the answer to a decision sent before the dialog was closed and reopened", async () => {
    let pending = [APPROVAL];
    const answer = deferred<unknown>();
    const { router, request } = renderInbox({ "exec.approval.list": () => ({ pending }), "exec.approval.approve": () => answer.promise });
    await openApproval();
    approveOnce();
    await within(screen.getByRole("dialog")).findByText("Waiting for Dewee to confirm…");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    // The card's Review stays reachable but inert while the decision is in flight.
    expectBlocked(await screen.findByRole("button", { name: "Review" }), "Waiting for Dewee to confirm…", request);
    await act(async () => router.navigate("/inbox?review=apv-1"));
    // The review opens once the request is read again.
    expect(await within(await screen.findByRole("dialog")).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    pending = [];
    await act(async () => answer.resolve({ resolved: true, decision: "allow-once" }));
    expect(await screen.findByText("Approved · runs once")).toBeTruthy();
  });
});

/**
 * A workflow's approval node as the Gateway serves it: no command, no hash, no agent, and the
 * person who started the run as the requester. The step's title and reason come from the node.
 */
const WORKFLOW_STEP = {
  id: "wfnode:run-1:approve_step:1",
  approvalType: "workflow_node",
  commandSummary: "Check the weekly report",
  command: "",
  commandHash: "",
  approveAllowed: true,
  agentId: "",
  status: "pending",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
  requestReason: "A person checks the numbers before they are sent",
  requesterUserId: "user-7",
  evidence: { workflow_id: "wf-1", version: "3", run_id: "run-1", node_id: "approve_step", attempt_group: "1" },
};

/** A workflow publish as the Gateway serves it. */
const WORKFLOW_PUBLISH = {
  ...WORKFLOW_STEP,
  id: "wfpub:wf-1:abc:1",
  approvalType: "workflow_publish",
  commandSummary: "Publish workflow Weekly report (weekly-report)",
  requestReason: "Ready for the team",
  evidence: { workflow_id: "wf-1", definition_hash: "abc", node_count: "4", side_effect_nodes: "send_mail" },
};

describe("workflow approvals", () => {
  it("names a workflow step and its requester as served, never as an agent", async () => {
    renderInbox({ "exec.approval.list": () => ({ pending: [WORKFLOW_STEP] }) });
    // The row says what it is and that a person asked: the server sends only their user id.
    expect(await screen.findByText(/Workflow step · A person/)).toBeTruthy();
    expect(screen.queryByText(/Agent ·/)).toBeNull();
    const dialog = await openApproval();
    expect(within(dialog).getByText("Check the weekly report")).toBeTruthy();
    expect(within(dialog).getByText("Workflow step")).toBeTruthy();
    expect(within(dialog).getByText("approve_step")).toBeTruthy();
    expect(within(dialog).getByText("Workflow version")).toBeTruthy();
    expect(within(dialog).getByText("Reason given")).toBeTruthy();
    expect(within(dialog).queryByText("Agent's reason")).toBeNull();
    expect(within(dialog).getByText(/The workflow run continues past this step/)).toBeTruthy();
    // No command is served, and none is asked for.
    expect(within(dialog).queryByText(/can't show the full command/)).toBeNull();
    expect(within(dialog).queryByText("Exact command")).toBeNull();
  });

  it("approves a workflow step without a command, following the server's approve_allowed", async () => {
    const approve = vi.fn(() => ({ resolved: true }));
    renderInbox({ "exec.approval.list": () => ({ pending: [WORKFLOW_STEP] }), "exec.approval.approve": approve });
    await openApproval();
    const open = screen.getByRole("button", { name: "Approve once…" });
    expect(open.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(open);
    expect(screen.getByText(/Dewee first checks that the run is still waiting on it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(screen.queryByText("Approved · runs once")).toBeNull();
    expect(approve).toHaveBeenCalledWith(
      { id: WORKFLOW_STEP.id, commandHash: "", approvalType: "workflow_node", idempotencyKey: expect.stringMatching(UUID) },
      expect.any(Function),
      {},
    );
  });

  it("denies a workflow step with the person's reason", async () => {
    const deny = vi.fn(() => ({ resolved: true }));
    renderInbox({ "exec.approval.list": () => ({ pending: [WORKFLOW_STEP] }), "exec.approval.deny": deny });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    expect(screen.getByText(/won't continue past this step/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: " The numbers are wrong " } });
    fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledWith(
      {
        id: WORKFLOW_STEP.id,
        commandHash: "",
        approvalType: "workflow_node",
        idempotencyKey: expect.stringMatching(UUID),
        reason: "The numbers are wrong",
      },
      expect.any(Function),
      {},
    );
  });

  it("shows a workflow publish and approves it without a command", async () => {
    const approve = vi.fn(() => ({ resolved: true }));
    renderInbox({ "exec.approval.list": () => ({ pending: [WORKFLOW_PUBLISH] }), "exec.approval.approve": approve });
    expect(await screen.findByText(/Workflow publish · A person/)).toBeTruthy();
    const dialog = await openApproval();
    expect(within(dialog).getByText("Publish workflow Weekly report (weekly-report)")).toBeTruthy();
    expect(within(dialog).getByText("Steps")).toBeTruthy();
    expect(within(dialog).getByText("send_mail")).toBeTruthy();
    expect(within(dialog).getByText(/published as a new version/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(
      { id: WORKFLOW_PUBLISH.id, commandHash: "", approvalType: "workflow_publish", idempotencyKey: expect.stringMatching(UUID) },
      expect.any(Function),
      {},
    );
  });

  it("labels a publish an agent asked for as the agent's", async () => {
    renderInbox({
      "exec.approval.list": () => ({
        pending: [{ ...WORKFLOW_PUBLISH, evidence: { ...WORKFLOW_PUBLISH.evidence, requested_by_agent_id: "builder" } }],
      }),
    });
    expect(await screen.findByText(/Workflow publish · Agent/)).toBeTruthy();
  });

  it("still follows the server when it does not allow approving a workflow approval", async () => {
    const { request } = renderInbox({ "exec.approval.list": () => ({ pending: [{ ...WORKFLOW_STEP, approveAllowed: false }] }) });
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), /doesn't allow approving this request/, request);
  });

  const LOCALES = {
    en: {
      review: "Review",
      dialog: "Dewee approval",
      approve: "Approve once…",
      confirm: "Approve",
      again: "Review again",
      deny: { open: "Deny…", reason: "Reason (required)", send: "Deny request", done: "Denied" },
      chip: "Blocked",
      notRecorded: /couldn't record this decision|Try again|didn't accept this decision/,
    },
    vi: {
      review: "Xem xét",
      dialog: "Phê duyệt Dewee",
      approve: "Duyệt một lần…",
      confirm: "Duyệt",
      again: "Xem xét lại",
      deny: { open: "Từ chối…", reason: "Lý do (bắt buộc)", send: "Từ chối yêu cầu", done: "Đã từ chối" },
      chip: "Bị chặn",
      notRecorded: /chưa ghi nhận được|Hãy thử lại|không chấp nhận quyết định/,
    },
  } as const;

  /** Each workflow refusal code with what the dialog says when approve is withheld, and after a refused approve. */
  const WORKFLOW_REASONS = [
    {
      locale: "en" as const,
      reason: "requester_cannot_decide",
      blocked: "You asked for this publish, so another workspace owner or admin must approve it. You can still deny it.",
      why: "Reason: you asked for this publish, so another workspace owner or admin must approve it. You can still deny it.",
    },
    {
      locale: "en" as const,
      reason: "draft_changed",
      blocked:
        "The workflow changed after this publish was requested, so it can't be approved. Ask the agent to request the publish again. You can still deny this one.",
      why: "Reason: the workflow changed after this publish was requested. Ask the agent to request the publish again. You can still deny this one.",
    },
    {
      locale: "en" as const,
      reason: "optimizer_draft",
      blocked:
        "This draft came from the optimizer, so it's published by approving its improvement suggestion, not here. You can still deny this one.",
      why: "Reason: this draft came from the optimizer, so it's published by approving its improvement suggestion, not here. You can still deny this one.",
    },
    {
      locale: "en" as const,
      reason: "invalid_scope",
      blocked: "This request no longer matches anything in this workspace, so it can't be approved. You can still deny it.",
      why: "Reason: this request no longer matches anything in this workspace. You can still deny it.",
    },
    {
      locale: "vi" as const,
      reason: "requester_cannot_decide",
      blocked:
        "Bạn là người yêu cầu xuất bản này, nên một chủ sở hữu hoặc quản trị viên khác của không gian làm việc phải duyệt. Bạn vẫn có thể từ chối.",
      why: "Lý do: bạn là người yêu cầu xuất bản này, nên một chủ sở hữu hoặc quản trị viên khác của không gian làm việc phải duyệt. Bạn vẫn có thể từ chối.",
    },
    {
      locale: "vi" as const,
      reason: "draft_changed",
      blocked:
        "Quy trình đã thay đổi sau khi yêu cầu xuất bản này được gửi, nên không thể duyệt. Hãy nhờ agent gửi lại yêu cầu xuất bản. Bạn vẫn có thể từ chối yêu cầu này.",
      why: "Lý do: quy trình đã thay đổi sau khi yêu cầu xuất bản này được gửi. Hãy nhờ agent gửi lại yêu cầu xuất bản. Bạn vẫn có thể từ chối yêu cầu này.",
    },
    {
      locale: "vi" as const,
      reason: "optimizer_draft",
      blocked:
        "Bản nháp này do trình tối ưu tạo, nên được xuất bản bằng cách duyệt đề xuất cải tiến của nó, không phải ở đây. Bạn vẫn có thể từ chối yêu cầu này.",
      why: "Lý do: bản nháp này do trình tối ưu tạo, nên được xuất bản bằng cách duyệt đề xuất cải tiến của nó, không phải ở đây. Bạn vẫn có thể từ chối yêu cầu này.",
    },
    {
      locale: "vi" as const,
      reason: "invalid_scope",
      blocked: "Yêu cầu này không còn khớp với nội dung nào trong không gian làm việc này, nên không thể duyệt. Bạn vẫn có thể từ chối.",
      why: "Lý do: yêu cầu này không còn khớp với nội dung nào trong không gian làm việc này. Bạn vẫn có thể từ chối.",
    },
  ];

  function renderLocale(locale: "en" | "vi", handlers: Partial<Record<ClientMethod, FixtureHandler>>) {
    return renderScreen(InboxScreen, {
      path: "/inbox",
      locale,
      handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), ...handlers },
    });
  }

  async function denyIn(l: (typeof LOCALES)["en" | "vi"]) {
    fireEvent.click(screen.getByRole("button", { name: l.deny.open }));
    fireEvent.change(screen.getByLabelText(l.deny.reason), { target: { value: "Not this draft" } });
    fireEvent.click(screen.getByRole("button", { name: l.deny.send }));
    expect(await screen.findByText(l.deny.done)).toBeTruthy();
  }

  it.each(WORKFLOW_REASONS)("says why approve is withheld ($reason, $locale) and still denies", async ({ locale, reason, blocked }) => {
    const l = LOCALES[locale];
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    const { request } = renderLocale(locale, {
      "exec.approval.list": () => ({ pending: [{ ...WORKFLOW_PUBLISH, approveAllowed: false, approveBlockedReason: reason }] }),
      "exec.approval.deny": deny,
    });
    fireEvent.click(await screen.findByRole("button", { name: l.review }));
    await screen.findByRole("dialog", { name: l.dialog });
    expectBlocked(screen.getByRole("button", { name: l.approve }), blocked, request);
    await denyIn(l);
    expect(deny).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.some(([method]) => method === "exec.approval.approve")).toBe(false);
  });

  it("gives the generic line for a withheld approve whose reason this app does not know, and still denies", async () => {
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    const { request } = renderInbox({
      "exec.approval.list": () => ({ pending: [{ ...WORKFLOW_PUBLISH, approveAllowed: false, approveBlockedReason: "a_newer_code" }] }),
      "exec.approval.deny": deny,
    });
    await openApproval();
    expectBlocked(
      screen.getByRole("button", { name: "Approve once…" }),
      "Dewee doesn't allow approving this request from this app. You can still deny it.",
      request,
    );
    await denyIn(LOCALES.en);
    expect(deny).toHaveBeenCalledTimes(1);
  });

  it.each(WORKFLOW_REASONS)(
    "explains an approve the workflow refused ($reason, $locale), never inviting a retry, and offers only Deny after",
    async ({ locale, reason, blocked, why }) => {
      const l = LOCALES[locale];
      const approve = vi.fn(() => {
        throw new RpcError({ code: "FAILED_PRECONDITION", message: "", details: { relayCode: "approval_conflict", reason } });
      });
      const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
      // An older read that still offers approve: the refusal itself names the reason.
      const { request } = renderLocale(locale, {
        "exec.approval.list": () => ({ pending: [WORKFLOW_PUBLISH] }),
        "exec.approval.approve": approve,
        "exec.approval.deny": deny,
      });
      fireEvent.click(await screen.findByRole("button", { name: l.review }));
      await screen.findByRole("dialog", { name: l.dialog });
      fireEvent.click(screen.getByRole("button", { name: l.approve }));
      fireEvent.click(screen.getByRole("button", { name: l.confirm }));
      expect(await screen.findByText(why, { exact: false })).toBeTruthy();
      expect(screen.getByText(l.chip)).toBeTruthy();
      expect(screen.queryByText(l.notRecorded)).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: l.again }));
      expectBlocked(screen.getByRole("button", { name: l.approve }), blocked, request);
      await denyIn(l);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(deny).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps an exec_shell approval without its full command unapprovable", async () => {
    const { request } = renderInbox({
      "exec.approval.list": () => ({ pending: [{ ...APPROVAL, approvalType: "exec_shell", command: "", commandHash: "" }] }),
    });
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), /can't show the full command/, request);
  });

  it("says a decision this app refused itself was not sent, never that Dewee refused it", async () => {
    renderInbox({
      "exec.approval.list": () => ({ pending: [WORKFLOW_STEP] }),
      "exec.approval.deny": () => {
        throw new ClientError("incomplete-request", { code: "INVALID_REQUEST", message: "A reason is required to deny." });
      },
    });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "no" } });
    fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
    expect(await screen.findByText("Not sent")).toBeTruthy();
    expect(screen.getByText(/This app didn't send your decision/)).toBeTruthy();
    expect(screen.queryByText(/Dewee refused this decision/)).toBeNull();
  });

  it("still says Dewee refused a decision the server refused", async () => {
    renderInbox({
      "exec.approval.list": () => ({ pending: [WORKFLOW_STEP] }),
      "exec.approval.approve": () => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "command_hash is required." });
      },
    });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Dewee refused this decision/)).toBeTruthy();
    expect(screen.queryByText("Not sent")).toBeNull();
  });
});

describe("opening a review from the Inbox", () => {
  /** The first list read answers at once; every later one is held until the test answers it. */
  function heldReads(first: unknown = { pending: [APPROVAL] }) {
    const held: ReturnType<typeof deferred<unknown>>[] = [];
    let calls = 0;
    const list = vi.fn(() => {
      calls += 1;
      if (calls === 1) return first;
      const read = deferred<unknown>();
      held.push(read);
      return read.promise;
    });
    const answer = (i: number, value: unknown) => {
      const read = held[i];
      if (!read) throw new Error(`list read ${i} was never sent`);
      return act(async () => read.resolve(value));
    };
    return { list, answer };
  }

  it("does not count a list read sent before Review was clicked", async () => {
    const { list, answer } = heldReads();
    renderInbox({ "exec.approval.list": list });
    const review = await screen.findByRole("button", { name: "Review" });
    // A background read is under way when the person clicks.
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    fireEvent.click(review);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    // The earlier read still holds the request; the one sent after the click finds it decided.
    await answer(0, { pending: [APPROVAL] });
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
    await answer(1, { pending: [] });
    expect(await screen.findByRole("dialog", { name: "This request is no longer waiting" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
  });

  it("waits for a list read still under way before saying a request is no longer waiting", async () => {
    const { list, answer } = heldReads();
    renderScreen(InboxWithClient, {
      path: "/inbox",
      handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), "exec.approval.list": list },
    });
    const review = await screen.findByRole("button", { name: "Review" });
    const client = inboxClient;
    // As the read for this opening lands, another read starts before the screen updates.
    const unsubscribe = client?.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success" || list.mock.calls.length !== 2) return;
      const { queryKey } = event.query;
      queueMicrotask(() => void client?.refetchQueries({ queryKey, exact: true }));
    });
    fireEvent.click(review);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await answer(0, { pending: [] });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    unsubscribe?.();
    await act(async () => {});
    expect(screen.getByText("Checking with Dewee…")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The newer read still finds the request waiting: the review opens.
    await answer(1, { pending: [APPROVAL] });
    expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "This request is no longer waiting" })).toBeNull();
  });

  it("adds one history entry however often Review is clicked while the request is read", async () => {
    const { list, answer } = heldReads();
    const { router } = renderInbox({ "exec.approval.list": list });
    const review = await screen.findByRole("button", { name: "Review" });
    fireEvent.click(review);
    fireEvent.click(review);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await answer(0, { pending: [APPROVAL] });
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Dewee approval" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // One Back leaves for the plain Inbox and does not reopen the review.
    await act(async () => router.navigate(-1));
    expect(router.state.location.search).toBe("");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("drops a review waiting offline when the person moves to another tab", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const { router } = renderInbox({ "exec.approval.list": list });
    const review = await screen.findByRole("button", { name: "Review" });
    act(() => onlineManager.setOnline(false));
    fireEvent.click(review);
    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Done" }));
    expect(router.state.location.search).toBe("?tab=done");
    expect(screen.queryByText(/You're offline/)).toBeNull();
    // Back online the list is read again, and nothing opens by itself.
    const reads = list.mock.calls.length;
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(router.state.location.search).toBe("?tab=done");
  });

  it("does not open a review waiting offline after the person left the Inbox", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const { router } = renderScreen(InboxOrChat, {
      path: "/inbox",
      pattern: "*",
      handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), "exec.approval.list": list },
    });
    const review = await screen.findByRole("button", { name: "Review" });
    act(() => onlineManager.setOnline(false));
    fireEvent.click(review);
    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    await act(async () => router.navigate("/chat"));
    const reads = list.mock.calls.length;
    act(() => onlineManager.setOnline(true));
    // Leaving the Inbox cancelled its waiting read, so nothing is asked once back online.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(list.mock.calls.length).toBe(reads);
    expect(screen.getByText("Chat")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    { locale: "en" as const, checking: "Checking with Dewee…", failed: "Couldn't load this", retry: "Try again", review: "Review" },
    { locale: "vi" as const, checking: "Đang kiểm tra với Dewee…", failed: "Không tải được", retry: "Thử lại", review: "Xem xét" },
  ])("ends the wait for a list read that never answers and offers to try again ($locale)", async (copy) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { list, answer } = heldReads();
      renderScreen(InboxScreen, {
        path: "/inbox",
        locale: copy.locale,
        handlers: { "native_task.list": () => ({ tasks: [], count: 0 }), "exec.approval.list": list },
      });
      fireEvent.click(await screen.findByRole("button", { name: copy.review }));
      expect(await screen.findByText(copy.checking)).toBeTruthy();
      // The clock also moves with real time here, so stop a margin short of the limit.
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS - 1_000));
      expect(screen.getByText(copy.checking)).toBeTruthy();
      act(() => vi.advanceTimersByTime(1_000));
      expect(screen.queryByText(copy.checking)).toBeNull();
      expect(screen.getByText(copy.failed)).toBeTruthy();
      // A late answer updates the list but does not open the review by itself.
      await answer(0, { pending: [{ ...APPROVAL, commandSummary: "Send revised restock quote" }] });
      expect(await screen.findByText("Send revised restock quote")).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
      // Trying again sends a new read, and the review opens on its answer.
      fireEvent.click(screen.getByRole("button", { name: copy.retry }));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      await answer(1, { pending: [APPROVAL] });
      expect(await screen.findByRole("dialog")).toBeTruthy();
      expect(screen.queryByText(copy.failed)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the wait and the list skeleton for a link whose first read never answers, and recovers on Try again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const hung = deferred<unknown>();
      let calls = 0;
      const list = vi.fn(() => (++calls === 1 ? hung.promise : { pending: [APPROVAL] }));
      const { container } = renderInbox({ "exec.approval.list": list }, "/inbox?review=apv-1");
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      expect(screen.getByText("Couldn't load this")).toBeTruthy();
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      // The read that never answered is dropped, not joined again.
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
      expect(list).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Couldn't load this")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for a fresh answer when a person tries a review again after its read ran out of time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const hung = deferred<unknown>();
      const list = vi.fn((_params: unknown, _emit: unknown, _options?: RequestOptions) =>
        list.mock.calls.length === 1 ? hung.promise : { pending: [APPROVAL] },
      );
      renderInbox({ "exec.approval.list": list }, "/inbox?review=apv-1");
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
      expect(list).toHaveBeenCalledTimes(2);
      expect(list.mock.calls[1]?.[2]).toMatchObject({ fresh: true });
      // Opening the review from its link is not a press.
      expect(list.mock.calls[0]?.[2]?.fresh).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the timed-out notice and its focused Try again in place while the new read runs, until it runs out again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const hung = [deferred<unknown>(), deferred<unknown>()];
      let calls = 0;
      const list = vi.fn(() => {
        calls += 1;
        return calls <= 2 ? (hung[calls - 1] as ReturnType<typeof deferred<unknown>>).promise : { pending: [APPROVAL] };
      });
      const { container } = renderInbox({ "exec.approval.list": list }, "/inbox?review=apv-1");
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      const button = screen.getByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      // The new read runs: the same focused button, inert with its reason, one notice and no skeleton.
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
      expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
      expect(document.activeElement).toBe(button);
      expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Trying again…");
      expect(screen.getAllByText("Couldn't load this")).toHaveLength(1);
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      // It never answers either: once the wait runs out again the same button is ready.
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
      expect(document.activeElement).toBe(button);
      fireEvent.click(button);
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the timed-out notice and its focused Try again in place when the new read fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const hung = deferred<unknown>();
      let calls = 0;
      const list = vi.fn(() => {
        calls += 1;
        if (calls === 1) return hung.promise;
        if (calls <= 3) throw new Error("socket closed");
        return { pending: [APPROVAL] };
      });
      renderInbox({ "exec.approval.list": list }, "/inbox?review=apv-1");
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      const button = screen.getByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
      // The new read fails, and so does the read rule's one more try: the same notice says so.
      await act(async () => vi.advanceTimersByTime(1_000));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
      expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
      expect(document.activeElement).toBe(button);
      expect(screen.getAllByText("Couldn't load this")).toHaveLength(1);
      fireEvent.click(button);
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
      expect(list).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps explaining the failure the timed-out notice showed while its next Try again runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const first = deferred<unknown>();
      const last = deferred<unknown>();
      let calls = 0;
      const list = vi.fn(() => {
        calls += 1;
        if (calls === 1) return first.promise;
        // The server answers, but can't list them just now: not "Dewee didn't answer".
        if (calls <= 3) throw new RpcError({ code: "UNAVAILABLE", message: "busy" });
        return last.promise;
      });
      renderInbox({ "exec.approval.list": list }, "/inbox?review=apv-1");
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      const button = screen.getByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      // The read rule's one more try waits out its backoff.
      await act(async () => vi.advanceTimersByTime(2_500));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      const answered = "This didn't load. Your data is safe; try again in a moment.";
      expect(await screen.findByText(answered)).toBeTruthy();
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
      // The next Try again: while its read runs, the notice still explains the failure it showed.
      fireEvent.click(button);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
      expect(screen.getByText(answered)).toBeTruthy();
      expect(screen.queryByText(/Dewee didn't answer/)).toBeNull();
      expect(document.activeElement).toBe(button);
      await act(async () => last.resolve({ pending: [APPROVAL] }));
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows one notice when a read that ran out of time then fails, and its Try again opens the review", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const reads: ReturnType<typeof deferred<unknown>>[] = [];
      let calls = 0;
      const list = vi.fn(() => {
        if (++calls === 1) return { pending: [APPROVAL] };
        if (calls > 3) return { pending: [APPROVAL] };
        const read = deferred<unknown>();
        reads.push(read);
        return read.promise;
      });
      renderInbox({ "exec.approval.list": list });
      fireEvent.click(await screen.findByRole("button", { name: "Review" }));
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      expect(screen.getAllByText("Couldn't load this")).toHaveLength(1);
      // The transport gives up on the read later, and on its one retry.
      await act(async () => reads[0]?.reject(new Error("socket closed")));
      await act(async () => vi.advanceTimersByTime(1_000));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      await act(async () => reads[1]?.reject(new Error("socket closed")));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Couldn't load this"));
      expect(screen.getAllByText("Couldn't load this")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
      expect(screen.queryByText("Couldn't load this")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries again, without a new history entry, when Review is clicked after the wait ran out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { list, answer } = heldReads();
      const { router } = renderInbox({ "exec.approval.list": list });
      const review = await screen.findByRole("button", { name: "Review" });
      fireEvent.click(review);
      expect(await screen.findByText("Checking with Dewee…")).toBeTruthy();
      act(() => vi.advanceTimersByTime(LOAD_TIMEOUT_MS));
      expect(screen.getByText("Couldn't load this")).toBeTruthy();
      const entry = router.state.location.key;
      fireEvent.click(review);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      expect(router.state.location.key).toBe(entry);
      await answer(1, { pending: [APPROVAL] });
      expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no wait behind an open review while the list is read again", async () => {
    const { list, answer } = heldReads();
    renderInbox({ "exec.approval.list": list });
    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await answer(0, { pending: [APPROVAL] });
    expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(screen.queryByText("Checking with Dewee…")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve once…" })).toBeTruthy();
  });

  it("keeps the waiting line's status region mounted, so the line is announced when it appears", async () => {
    const { list, answer } = heldReads();
    renderInbox({ "exec.approval.list": list });
    const review = await screen.findByRole("button", { name: "Review" });
    const before = screen.getAllByRole("status");
    fireEvent.click(review);
    const line = await screen.findByText("Checking with Dewee…");
    // The same, already mounted region receives the text.
    expect(line.getAttribute("role")).toBe("status");
    expect(line.getAttribute("aria-live")).toBe("polite");
    expect(before).toContain(line);
    await answer(0, { pending: [APPROVAL] });
    expect(await screen.findByRole("dialog", { name: "Dewee approval" })).toBeTruthy();
    expect(line.isConnected).toBe(true);
    expect(line.textContent).toBe("");
  });
});

/** The query client of the last rendered `InboxWithClient`. */
let inboxClient: QueryClient | undefined;
function InboxWithClient() {
  inboxClient = useQueryClient();
  return <InboxScreen />;
}

/** The Inbox, and a stand-in for the room the person moves to. */
function InboxOrChat() {
  return useLocation().pathname === "/inbox" ? <InboxScreen /> : <p>Chat</p>;
}

/**
 * Approvals as the upstream serves them, mapped by the hosts' own rule (`mapApprovalList`): the
 * screens name each one by its external id, and a decision is sent to its row id.
 */
describe("a decision is addressed by the approval's row id", () => {
  const RUN = "0b6a4c1e-2d3f-4a5b-8c7d-9e0f1a2b3c4d";
  const ROW = "6f1c0f4e-1111-4c2b-9d3e-aaaaaaaaaaaa";
  const wire = (over: Record<string, unknown>) => ({
    id: ROW,
    command_summary: "Check the weekly report",
    command: "",
    command_hash: "",
    approve_allowed: true,
    status: "pending",
    created_at: Math.floor(Date.now() / 1000) - 60,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    ...over,
  });
  const served = (raw: Record<string, unknown>) => () => mapApprovalList({ approvals: [raw] }, true);

  it("explains a withheld approve from the served approve_blocked_reason", async () => {
    const { request } = renderInbox({
      "exec.approval.list": served(
        wire({
          external_id: `wfpub:${RUN}:abc:1`,
          approval_type: "workflow_publish",
          approve_allowed: false,
          approve_blocked_reason: "requester_cannot_decide",
        }),
      ),
    });
    await openApproval();
    expectBlocked(screen.getByRole("button", { name: "Approve once…" }), /another workspace owner or admin must approve it/, request);
    expect(screen.getByRole("button", { name: "Deny…" }).getAttribute("aria-disabled")).toBeNull();
  });

  it.each([
    ["approve", "workflow_node"],
    ["deny", "workflow_node"],
    ["approve", "workflow_publish"],
  ] as const)("sends a %s of a %s approval to its row id, never the external id", async (kind, type) => {
    const external = type === "workflow_node" ? `wfnode:${RUN}:gate:1` : `wfpub:${RUN}:abc:1`;
    const decide = vi.fn((_params: unknown) => ({ resolved: true }));
    renderInbox({
      "exec.approval.list": served(wire({ external_id: external, approval_type: type })),
      [kind === "approve" ? "exec.approval.approve" : "exec.approval.deny"]: decide,
    });
    await openApproval();
    if (kind === "approve") {
      fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(await screen.findByText("Approved")).toBeTruthy();
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
      fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "Wrong numbers" } });
      fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
      expect(await screen.findByText("Denied")).toBeTruthy();
    }
    expect(decide).toHaveBeenCalledTimes(1);
    const sent = decide.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ id: ROW, commandHash: "", approvalType: type, idempotencyKey: expect.stringMatching(UUID) });
    expect(String(sent.id)).not.toContain(":");
  });

  it("sends a command's approval to its row id too, with its hash", async () => {
    const approve = vi.fn(() => ({ resolved: true, decision: "allow-once" }));
    renderInbox({
      "exec.approval.list": served(
        wire({ external_id: `exec-${RUN}`, approval_type: "exec_shell", command: "deploy --prod", command_hash: "sha256:a" }),
      ),
      "exec.approval.approve": approve,
    });
    await openApproval();
    approveOnce();
    expect(await screen.findByText("Approved · runs once")).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(
      { id: ROW, commandHash: "sha256:a", approvalType: "exec_shell", idempotencyKey: expect.stringMatching(UUID) },
      expect.any(Function),
      {},
    );
  });

  it("falls back to the approval's id when no row id is known", async () => {
    const approve = vi.fn(() => ({ resolved: true, decision: "allow-once" }));
    renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, id: `exec-${RUN}` }] }), "exec.approval.approve": approve });
    await openApproval();
    approveOnce();
    expect(await screen.findByText("Approved · runs once")).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(
      { id: `exec-${RUN}`, commandHash: APPROVAL.commandHash, idempotencyKey: expect.stringMatching(UUID) },
      expect.any(Function),
      {},
    );
  });

  it("matches the outcome to the listed request by its external id after a not-found", async () => {
    const approve = vi.fn(() => {
      throw new RpcError({ code: "NOT_FOUND", message: "not found" });
    });
    renderInbox({
      "exec.approval.list": served(wire({ external_id: `wfnode:${RUN}:gate:1`, approval_type: "workflow_node" })),
      "exec.approval.approve": approve,
    });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/couldn't record this decision/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
  });
});
