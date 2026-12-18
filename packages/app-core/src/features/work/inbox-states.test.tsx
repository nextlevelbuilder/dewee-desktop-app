// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InboxScreen from "../../screens/inbox";
import TasksScreen from "../../screens/tasks";
import { scopeOf } from "../conversation/scope";
import { APPROVALS_LIVE_RECHECK_MS } from "./hooks";
import { reviewLinkState } from "./return-path";
import { expectBlocked, renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

const NO_TASKS = () => ({ tasks: [], count: 0 });
const NO_APPROVALS = () => ({ pending: [] });

afterEach(cleanup);

describe("inbox never shows a false empty state", () => {
  it("reports a task load failure instead of 'nothing needs you'", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        },
      },
    });
    expect(await screen.findByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("What needs you.");
    expect(screen.getByRole("tab", { name: "Needs me" })).toBeTruthy();
  });

  it("says a malformed reply can't be read, without a retry that cannot help", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": () => ({}) } });
    expect(await screen.findByText("This reply couldn't be read", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Chat" })).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("explains missing access without offering a retry", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox",
      handlers: {
        "native_task.list": NO_TASKS,
        "exec.approval.list": () => {
          throw new RpcError({ code: "UNAUTHORIZED", message: "no" });
        },
      },
    });
    expect(await screen.findByText("You don't have access to this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows the empty state only when every enabled source answered", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS } });
    expect(await screen.findByText("Nothing needs you")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
  });

  describe("lists and counts only requests that can still be decided", () => {
    const item = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      commandSummary: `Request ${id}`,
      command: "run",
      approveAllowed: true,
      status: "pending",
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 3_600_000,
      commandHash: "sha256:x",
      ...over,
    });

    it("leaves out a request the server reports expired, whatever this device's clock says", async () => {
      const list = () => ({ pending: [item("live"), item("old", { status: "expired", expired: true, actionable: false })] });
      renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
      expect(await screen.findByText("Request live")).toBeTruthy();
      expect(screen.queryByText("Request old")).toBeNull();
      expect(screen.getByRole("tab", { name: "Needs me 1" })).toBeTruthy();
      expect(screen.queryByText("expired")).toBeNull();
    });

    it("leaves out a request whose expiry time has passed on this device", async () => {
      const list = () => ({ pending: [item("late", { expiresAt: Date.now() - 1000 })] });
      renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
      expect(await screen.findByText("Nothing needs you")).toBeTruthy();
      expect(screen.queryByText("Request late")).toBeNull();
      expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
    });

    it("leaves out a request the server says can no longer be acted on", async () => {
      const list = () => ({ pending: [item("closed", { actionable: false })] });
      renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
      expect(await screen.findByText("Nothing needs you")).toBeTruthy();
      expect(screen.queryByText("Request closed")).toBeNull();
      expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
    });

    it("drops a request that expires while the inbox is open, without reading the list again", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const list = vi.fn(() => ({ pending: [item("soon", { expiresAt: Date.now() + 5_000 }), item("later")] }));
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request soon")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Needs me 2" })).toBeTruthy();
        const reads = list.mock.calls.length;
        act(() => vi.advanceTimersByTime(5_100));
        expect(screen.queryByText("Request soon")).toBeNull();
        expect(screen.getByText("Request later")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Needs me 1" })).toBeTruthy();
        expect(list).toHaveBeenCalledTimes(reads);
      } finally {
        vi.useRealTimers();
      }
    });

    describe("follows the server while the inbox is open", () => {
      let visibility: DocumentVisibilityState = "visible";
      const setVisibility = (next: DocumentVisibilityState) => {
        visibility = next;
        act(() => {
          document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
        });
      };
      beforeEach(() => {
        visibility = "visible";
        vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
        vi.useFakeTimers({ shouldAdvanceTime: true });
      });
      afterEach(() => {
        setVisibility("visible");
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      it("shows a request that became pending on the server after the next timed read", async () => {
        const server = { pending: [item("first")] };
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": () => server, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request first")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Needs me 1" })).toBeTruthy();
        server.pending = [item("first"), item("second")];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(await screen.findByText("Request second")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Needs me 2" })).toBeTruthy();
      });

      it("drops a request the server withdrew, such as one whose run was cancelled, after the next timed read", async () => {
        const server = { pending: [item("cancelled")] };
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": () => server, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request cancelled")).toBeTruthy();
        server.pending = [];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        await waitFor(() => expect(screen.queryByText("Request cancelled")).toBeNull());
        expect(screen.getByRole("tab", { name: "Needs me 0" })).toBeTruthy();
        expect(screen.getByText("Nothing needs you")).toBeTruthy();
      });

      it("reads nothing on a timer while the page is hidden, and reads again when it is shown", async () => {
        const server = { pending: [item("first")] };
        const list = vi.fn(() => server);
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request first")).toBeTruthy();
        const reads = list.mock.calls.length;
        setVisibility("hidden");
        server.pending = [item("first"), item("second")];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3 * APPROVALS_LIVE_RECHECK_MS);
        });
        expect(list).toHaveBeenCalledTimes(reads);
        expect(screen.queryByText("Request second")).toBeNull();
        setVisibility("visible");
        expect(await screen.findByText("Request second")).toBeTruthy();
        expect(list).toHaveBeenCalledTimes(reads + 1);
        expect(screen.getByRole("tab", { name: "Needs me 2" })).toBeTruthy();
      });

      it("keeps the explanation of a request no longer waiting open through a timed read", async () => {
        // The timed read is held unanswered, so the screen is checked while it is under way.
        let answer: (() => void) | undefined;
        let held = false;
        const list = vi.fn(() => (held ? new Promise((resolve) => (answer = () => resolve({ pending: [] }))) : { pending: [] }));
        renderScreen(InboxScreen, {
          path: "/inbox?review=gone",
          state: reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE })),
          handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS },
        });
        const dialog = await screen.findByRole("dialog", { name: "This request is no longer waiting" });
        const close = within(dialog).getByRole("button", { name: "Close" });
        close.focus();
        const reads = list.mock.calls.length;
        held = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(list.mock.calls.length).toBeGreaterThan(reads);
        expect(screen.getByRole("dialog", { name: "This request is no longer waiting" })).toBe(dialog);
        expect(document.activeElement).toBe(close);
        expect(screen.queryByText("Checking with Dewee…")).toBeNull();
        await act(async () => {
          answer?.();
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByRole("dialog", { name: "This request is no longer waiting" })).toBe(dialog);
        expect(document.activeElement).toBe(close);
      });

      it("keeps an open review and what was typed in it through a timed read", async () => {
        const list = vi.fn(() => ({ pending: [item("open")] }));
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
        fireEvent.click(await screen.findByRole("button", { name: "Review" }));
        fireEvent.click(await screen.findByRole("button", { name: "Deny…" }));
        const reason = screen.getByLabelText("Reason (required)");
        fireEvent.change(reason, { target: { value: "Not this week" } });
        reason.focus();
        const reads = list.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(list.mock.calls.length).toBeGreaterThan(reads);
        expect(screen.getByLabelText("Reason (required)")).toBe(reason);
        expect((reason as HTMLTextAreaElement).value).toBe("Not this week");
        expect(document.activeElement).toBe(reason);
      });

      it("says a timed read failed rather than showing the old list as current, and recovers on the next one", async () => {
        let down = false;
        const list = vi.fn(() => {
          if (down) throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
          return { pending: [item("first")] };
        });
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request first")).toBeTruthy();
        down = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS + 5_000);
        });
        expect(await screen.findByText("Couldn't load this")).toBeTruthy();
        expect(screen.queryByText("Request first")).toBeNull();
        expect(screen.getByRole("tab", { name: "Needs me" })).toBeTruthy();
        down = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(await screen.findByText("Request first")).toBeTruthy();
        expect(screen.queryByText("Couldn't load this")).toBeNull();
        expect(screen.getByRole("tab", { name: "Needs me 1" })).toBeTruthy();
      });

      it("after a failed timed read, waits as long as the server asked before reading again", async () => {
        let down = false;
        const list = vi.fn(() => {
          if (down) throw new RpcError({ code: "UNAVAILABLE", message: "busy", retryable: true, retryAfterMs: 120_000 });
          return { pending: [item("first")] };
        });
        renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS } });
        expect(await screen.findByText("Request first")).toBeTruthy();
        const reads = list.mock.calls.length;
        down = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(await screen.findByText("Couldn't load this")).toBeTruthy();
        expect(list).toHaveBeenCalledTimes(reads + 1);
        down = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(90_000);
        });
        expect(list).toHaveBeenCalledTimes(reads + 1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        expect(list).toHaveBeenCalledTimes(reads + 2);
        expect(await screen.findByText("Request first")).toBeTruthy();
      });

      it("stops timed reads once the inbox is closed", async () => {
        const list = vi.fn(() => ({ pending: [item("first")] }));
        const { unmount } = renderScreen(InboxScreen, {
          path: "/inbox",
          handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS },
        });
        expect(await screen.findByText("Request first")).toBeTruthy();
        const opened = list.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS);
        });
        expect(list.mock.calls.length).toBeGreaterThan(opened);
        unmount();
        const reads = list.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(150_000);
        });
        expect(list).toHaveBeenCalledTimes(reads);
      });

      it("leaves other readers of the requests, such as Tasks, without timed reads", async () => {
        const list = vi.fn(NO_APPROVALS);
        renderScreen(TasksScreen, {
          path: "/tasks",
          handlers: { "exec.approval.list": list, "teams.list": () => ({ teams: [], count: 0 }), "native_task.list": NO_TASKS },
        });
        await waitFor(() => expect(list).toHaveBeenCalled());
        const reads = list.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(150_000);
        });
        expect(list).toHaveBeenCalledTimes(reads);
      });
    });
  });

  it("says nothing can show when both approvals and tasks are off", () => {
    renderScreen(InboxScreen, { path: "/inbox", capabilities: {} });
    expect(screen.getByText("Nothing can show here yet")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("explains a review link this session opened to a request that is no longer waiting", async () => {
    renderScreen(InboxScreen, {
      path: "/inbox?review=gone",
      state: reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE })),
      handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS },
    });
    expect(await screen.findByRole("dialog", { name: "This request is no longer waiting" })).toBeTruthy();
  });

  it("says nothing about a request named only by an unstamped link", async () => {
    const { router } = renderScreen(InboxScreen, {
      path: "/inbox?review=gone",
      handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS },
    });
    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps notification settings read-only but reachable outside demo", async () => {
    renderScreen(InboxScreen, { path: "/inbox", handlers: { "exec.approval.list": NO_APPROVALS, "native_task.list": NO_TASKS } });
    const box = screen.getByRole("checkbox", { name: "Agent progress steps" }) as HTMLInputElement;
    expectBlocked(box, /doesn't sync notification settings/);
    expect(box.checked).toBe(false);
  });
});
