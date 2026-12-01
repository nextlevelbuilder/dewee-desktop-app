// @vitest-environment jsdom
import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import InboxScreen from "../../screens/inbox";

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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderInbox(handlers: Partial<Record<ClientMethod, FixtureHandler>>) {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport({ "native_task.list": () => ({ tasks: [], count: 0 }), ...handlers }),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter([{ path: "/inbox", element: <InboxScreen /> }], { initialEntries: ["/inbox"] });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

async function openApproval() {
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  return screen.findByRole("dialog", { name: "Dewee approval" });
}

afterEach(cleanup);

describe("approval decision flow", () => {
  it("shows pending until the server confirms, never optimistically", async () => {
    let pending = [APPROVAL];
    const answer = deferred<unknown>();
    const approve = vi.fn((params: unknown) => {
      expect(params).toEqual({ id: "apv-1", always: false });
      return answer.promise;
    });
    renderInbox({ "exec.approval.list": () => ({ pending }), "exec.approval.approve": approve });
    await openApproval();
    expect(screen.getByText(APPROVAL.command)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
    // Pending shows in the trusted dialog and on the inbox card behind it.
    expect(await within(screen.getByRole("dialog")).findByText("Waiting for Dewee to confirm…")).toBeTruthy();
    expect(screen.getAllByText("Waiting for Dewee to confirm…")).toHaveLength(2);
    expect(screen.queryByText("Approved · runs once")).toBeNull();
    pending = [];
    await act(async () => answer.resolve({ resolved: true, decision: "allow-once" }));
    expect(await screen.findByText("Approved · runs once")).toBeTruthy();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("requires a reason before denying", async () => {
    const deny = vi.fn(() => ({ resolved: true, decision: "deny" }));
    renderInbox({ "exec.approval.list": () => ({ pending: [APPROVAL] }), "exec.approval.deny": deny });
    await openApproval();
    fireEvent.click(screen.getByRole("button", { name: "Deny…" }));
    const confirm = screen.getByRole("button", { name: "Deny request" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reason (required)"), { target: { value: "  Use the other supplier  " } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(deny).toHaveBeenCalledWith({ id: "apv-1", reason: "Use the other supplier" }, expect.any(Function));
  });

  it("reconciles an unknown outcome by refetching, without resending", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    const approve = vi.fn(() => {
      throw new Error("socket closed");
    });
    renderInbox({ "exec.approval.list": list, "exec.approval.approve": approve });
    await openApproval();
    const listCalls = list.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
    expect(await screen.findByText(/couldn't re-check yet/, undefined, { timeout: 4000 })).toBeTruthy();
    const calls = list.mock.calls.length;
    listFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/it is still waiting for a decision/)).toBeTruthy();
    expect(list.mock.calls.length).toBeGreaterThan(calls);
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
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
    expect(await screen.findByText(/Dewee refused this decision/)).toBeTruthy();
  });

  it("disables approve when the full command is not available", async () => {
    renderInbox({ "exec.approval.list": () => ({ pending: [{ ...APPROVAL, command: "", approveAllowed: false }] }) });
    await openApproval();
    expect((screen.getByRole("button", { name: "Approve once…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/can't show the full command/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Deny…" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
