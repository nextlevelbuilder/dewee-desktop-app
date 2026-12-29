// @vitest-environment jsdom
import { createFixtureTransport, createServerCapabilities, type FixtureHandler, type Locale, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  stubMatchMedia,
  TEST_ACCOUNT,
} from "../../features/start/test-runtime.test-utils";
import { APPROVALS_LIVE_RECHECK_MS, workKeys } from "../../features/work/hooks";
import { useSession } from "../../shell/session";
import HomeScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

const approval = (id: string, over = {}) => ({
  id,
  commandSummary: `Run ${id}`,
  command: `run ${id}`,
  status: "pending",
  approveAllowed: true,
  ...over,
});
const task = (id: string, state: string, over = {}) => ({ task_id: id, subject: `Task ${id}`, display_state: state, ...over });

const denied = () => {
  throw new RpcError({ code: "PERMISSION_DENIED", message: "no" });
};
const broken = () => {
  throw new RpcError({ code: "INTERNAL", message: "boom", retryable: true });
};

/** Asks for a longer wait than the automatic retry sits through, so the failure shows at once. */
const busy = () => {
  throw new RpcError({ code: "RATE_LIMITED", message: "later", retryable: true, retryAfterMs: 60_000 });
};

type Handlers = Record<string, FixtureHandler>;

/** A server with everything Home reads: two things that wait, one running task, one conversation, some spend. */
const served = (): Handlers => ({
  "exec.approval.list": () => ({ pending: [approval("a/1")] }),
  "native_task.list": () => ({
    tasks: [task("t1", "needs_human"), task("t2", "running", { progress_percent: 40, progress_step: "Reading" }), task("t3", "completed")],
  }),
  "sessions.list": () => ({ sessions: [{ key: "agent:x:1", agentId: "x", title: "Weekly plan", updatedAt: "2026-01-02T03:04:05Z" }] }),
  "agents.list": () => ({ agents: [{ id: "x", name: "Mai" }] }),
  "usage.summary": () => ({ currency: "USD", periodStart: "2026-11-01", spent: 12.5, breakdown: [] }),
});

function home(handlers: Handlers, states: Record<string, string> = {}, locale: Locale = "en") {
  const { runtime } = createTestRuntime({ demo: false, locale });
  const seen: string[] = [];
  runtime.transport = createFixtureTransport(
    Object.fromEntries(
      Object.entries(handlers).map(([m, h]) => [
        m,
        ((...args) => {
          seen.push(m);
          return h(...args);
        }) as FixtureHandler,
      ]),
    ),
  );
  const on = { chat: "on", work: "on", usage: "on", ...states };
  const caps = createServerCapabilities({
    scope: () => "u1|w1",
    read: async () => ({ features: Object.fromEntries(Object.entries(on).map(([k, state]) => [k, { state }])) }),
  });
  caps.sync();
  runtime.capabilities = caps;
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  return { seen, ...renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter }) };
}

const card = (name: string) => screen.findByRole("region", { name });
const greeting = () => screen.getByRole("heading", { level: 1 }).textContent;
const CAPPED = "Home reads at most 100 items from each list, so some may be missing.";

describe("live Home", () => {
  it("shows what waits, running work, conversations and spend from the served reads, each opening its item", async () => {
    const { router } = home(served());
    const needs = within(await card("Needs you"));
    expect((await needs.findByRole("link", { name: /Run a\/1/ })).getAttribute("href")).toBe("/inbox?review=a%2F1");
    expect(needs.getByRole("link", { name: /Task t1/ }).getAttribute("href")).toBe("/tasks/t1");
    expect(needs.queryByText(/Task t2/)).toBeNull();
    const running = within(await card("Running now"));
    expect(running.getByRole("link", { name: /Task t2/ }).getAttribute("href")).toBe("/tasks/t2");
    expect(running.getByText("40%")).toBeTruthy();
    expect(running.queryByText(/Task t3/)).toBeNull();
    const talks = within(await card("Recent conversations"));
    expect((await talks.findByRole("link", { name: /Weekly plan/ })).getAttribute("href")).toBe("/chat/agent%3Ax%3A1");
    const spend = within(await card("Spent this month"));
    expect(await spend.findByText("$12.50")).toBeTruthy();
    expect(spend.getByText("November")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("2 things wait for you.");
    // The review link names this session, so the Inbox can explain a request that is gone.
    fireEvent.click(needs.getByRole("link", { name: /Run a\/1/ }));
    expect(router.state.location.state).toEqual({ workScope: "ws-test:u-test" });
  });

  it("leaves out an approval that already ran out of time", async () => {
    home({
      ...served(),
      "exec.approval.list": () => ({ pending: [approval("old", { expiresAt: Date.now() - 1000 })] }),
      "native_task.list": () => ({ tasks: [] }),
    });
    expect(await screen.findByText("Nothing needs you. Approvals and tasks that wait for you show up here.")).toBeTruthy();
    expect(screen.queryByText("Run old")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Nothing needs you right now.");
  });

  describe("rooms card", () => {
    const room = (id: string, latest: number, read: number, over = {}) => ({
      id,
      kind: "room",
      name: `Room ${id}`,
      role: "member",
      version: 1,
      status: "active",
      policy_epoch: 1,
      last_public_seq: latest,
      last_read_public_seq: read,
      new_member_history: "last_20",
      returning_member_history: "none",
      ...over,
    });
    const rooms = (list: object[], over = {}): Handlers => ({
      ...served(),
      "collab.directory": () => ({ users: [], self_user_id: "me" }),
      "collab.list": () => ({ rooms: list, self_user_id: "me", ...over }),
    });
    const show = (handlers: Handlers, locale: Locale = "en") => home(handlers, { collab: "on" }, locale);
    const roomsCard = async (name = "Rooms with activity") => within(await card(name));

    it("lists rooms with unread messages, each opening its room", async () => {
      show(rooms([room("a", 5, 2), room("b", 1, 1), room("d", 9, 0, { kind: "dm", name: "", dm_peer_user_id: "lan" })]));
      const c = await roomsCard();
      const link = await c.findByRole("link", { name: /Room a/ });
      expect(link.getAttribute("href")).toBe("/rooms/a");
      expect(link.textContent).toContain("3 unread");
      expect(c.queryByText("Room b")).toBeNull();
      expect(c.getAllByRole("listitem")).toHaveLength(1);
    });

    it("tells no unread apart from no room at all", async () => {
      show(rooms([room("b", 1, 1)]));
      expect(await (await roomsCard()).findByText("No unread messages in your rooms.")).toBeTruthy();
      cleanup();
      show(rooms([]));
      const c = await roomsCard();
      expect(await c.findByText("You're not in a room yet.")).toBeTruthy();
      expect(c.getByRole("link", { name: "New room" }).getAttribute("href")).toBe("/rooms/new");
    });

    it("claims nothing about unread messages while the list has more pages", async () => {
      show(rooms([room("b", 1, 1)], { next_cursor: "n" }));
      const c = await roomsCard();
      expect(await c.findByText(/some rooms may be missing/)).toBeTruthy();
      expect(c.queryByText(/No unread|not in a room/)).toBeNull();
    });

    it("explains a refusal without rooms or a retry", async () => {
      show({ ...rooms([]), "collab.list": denied });
      const c = await roomsCard();
      expect(await c.findByText("You don't have access to this")).toBeTruthy();
      expect(c.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(c.queryByText(/not in a room/)).toBeNull();
    });

    it("offers Try again after a failed read and fills in", async () => {
      let fail = true;
      show({ ...rooms([]), "collab.list": () => (fail ? broken() : { rooms: [room("a", 2, 0)], self_user_id: "me" }) });
      const c = await roomsCard();
      const retry = await c.findByRole("button", { name: "Try again" }, { timeout: 4000 });
      expect(c.getByText("Your rooms couldn't load.")).toBeTruthy();
      fail = false;
      fireEvent.click(retry);
      expect(await c.findByRole("link", { name: /Room a/ })).toBeTruthy();
    });

    it("says it is offline, not that there is no room, once a re-read failed and the next waits for a connection", async () => {
      let fail = false;
      const { queryClient } = show({
        ...rooms([]),
        "collab.list": () => (fail ? busy() : { rooms: [room("a", 2, 0)], self_user_id: "me" }),
      });
      const c = await roomsCard();
      await c.findByRole("link", { name: /Room a/ });
      fail = true;
      await act(() => queryClient().refetchQueries({ queryKey: ["rooms"] }));
      expect(await c.findByText(/Your rooms couldn't load|Too many/)).toBeTruthy();
      act(() => onlineManager.setOnline(false));
      act(() => void queryClient().refetchQueries({ queryKey: ["rooms"] }));
      expect(await c.findByText("You're offline. This loads when you're connected again.")).toBeTruthy();
      expect(c.queryByText(/not in a room|No unread|may be out of date/)).toBeNull();
      expect(c.queryByRole("link", { name: "New room" })).toBeNull();
      fail = false;
      act(() => onlineManager.setOnline(true));
      expect(await c.findByRole("link", { name: /Room a/ })).toBeTruthy();
    });

    it("is not shown, and reads nothing, on a server without rooms", async () => {
      const { seen } = home(served());
      await screen.findByRole("link", { name: /Weekly plan/ });
      expect(screen.queryByRole("region", { name: "Rooms with activity" })).toBeNull();
      expect(seen.filter((m) => m.startsWith("collab."))).toEqual([]);
    });

    it("is worded in Vietnamese", async () => {
      show(rooms([room("a", 2, 0)]), "vi");
      const c = await roomsCard("Phòng có hoạt động");
      expect(await c.findByText("2 chưa đọc")).toBeTruthy();
    });
  });

  it("reads and shows nothing for a section the server does not offer", async () => {
    const { seen } = home(served(), { work: "off", usage: "off" });
    await screen.findByRole("link", { name: /Weekly plan/ });
    expect(screen.getByText("Approvals and tasks are turned off on this server")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Spent this month" })).toBeNull();
    expect(new Set(seen)).toEqual(new Set(["sessions.list", "agents.list"]));
  });

  it("offers one Sign in again when this sign-in covers neither work nor spending", async () => {
    home(served(), { work: "scope_required", usage: "scope_required" });
    expect(await screen.findByText("This sign-in doesn't include approvals and tasks")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Sign in again" })).toHaveLength(1);
    cleanup();
    home(served(), { usage: "scope_required" });
    expect(await screen.findByText("This sign-in doesn't include spending")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Sign in again" })).toHaveLength(1);
  });

  it("explains a refused card without a retry, and leaves the others alone", async () => {
    home({ ...served(), "usage.summary": denied });
    const spend = within(await card("Spent this month"));
    expect(await spend.findByText("You don't have access to this")).toBeTruthy();
    expect(spend.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(await screen.findByRole("link", { name: /Weekly plan/ })).toBeTruthy();
  });

  it("never says nothing waits, or counts, while one of the two reads failed; Try again fills it in", async () => {
    let fail = true;
    const work = served();
    home({
      ...work,
      "exec.approval.list": () => ({ pending: [] }),
      "native_task.list": (...args) => (fail ? broken() : work["native_task.list"]!(...args)),
    });
    const needs = within(await card("Needs you"));
    const retry = await needs.findByRole("button", { name: "Try again" }, { timeout: 4000 });
    expect(needs.getByText("Your tasks couldn't load.")).toBeTruthy();
    expect(needs.queryByText(/Nothing needs you/)).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).not.toMatch(/waits? for you|Nothing needs you/);
    fail = false;
    fireEvent.click(retry);
    expect(await needs.findByRole("link", { name: /Task t1/ })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("One thing waits for you.");
  });

  it("keeps refused approvals out of the cache across a rate limit and a return to Home", async () => {
    let answer: FixtureHandler = served()["exec.approval.list"]!;
    const { queryClient, router } = home({ ...served(), "exec.approval.list": (...args) => answer(...args) });
    const needs = within(await card("Needs you"));
    await needs.findByRole("link", { name: /Run a\/1/ });
    const queryKey = workKeys.approvals("ws-test:u-test");
    const reread = () => act(async () => void (await queryClient().refetchQueries({ queryKey })));
    answer = denied;
    await reread();
    await needs.findByText("You don't have access to approvals.");
    expect(queryClient().getQueryData(queryKey)).toBeUndefined();
    expect(needs.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
    answer = busy;
    await reread();
    await needs.findByText("Approvals couldn't load.");
    expect(needs.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
    expect(needs.getByRole("link", { name: /Task t1/ })).toBeTruthy();
    expect(greeting()).not.toMatch(/wait/);
    await act(() => router.navigate("/tasks"));
    await act(() => router.navigate("/"));
    const back = within(await card("Needs you"));
    await back.findByText("Approvals couldn't load.");
    expect(back.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
    answer = () => ({ pending: [approval("new")] });
    await reread();
    expect(await back.findByRole("link", { name: /Run new/ })).toBeTruthy();
    expect(back.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
  });

  it("keeps what it read after a passing failure, marked as possibly old, and drops it after a refusal", async () => {
    let answer: FixtureHandler = served()["exec.approval.list"]!;
    const { queryClient } = home({ ...served(), "exec.approval.list": (...args) => answer(...args) });
    const needs = within(await card("Needs you"));
    await needs.findByRole("link", { name: /Run a\/1/ });
    const reread = () => act(async () => void (await queryClient().refetchQueries({ queryKey: ["work"] })));
    answer = busy;
    await reread();
    expect(await needs.findByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(needs.getByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).not.toMatch(/wait/);
    answer = denied;
    await reread();
    // Only one of the card's two reads is refused, so the notice names it.
    expect(await needs.findByText("You don't have access to approvals.")).toBeTruthy();
    expect(needs.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
  });

  it("says it is offline instead of loading forever, then fills in when the connection returns", async () => {
    onlineManager.setOnline(false);
    home(served());
    const needs = within(await card("Needs you"));
    // Both of its reads wait, said once.
    expect(await needs.findAllByText("You're offline. This loads when you're connected again.")).toHaveLength(1);
    act(() => onlineManager.setOnline(true));
    expect(await needs.findByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(needs.queryByText(/You're offline/)).toBeNull();
  });

  it("shows five things that wait and says how many more the Inbox holds, giving no number for a cut-off list", async () => {
    const six = Array.from({ length: 6 }, (_, i) => approval(`n${i}`));
    home({ ...served(), "exec.approval.list": () => ({ pending: six }) });
    let needs = within(await card("Needs you"));
    expect((await needs.findByRole("link", { name: "2 more in the Inbox" })).getAttribute("href")).toBe("/inbox");
    expect(needs.getAllByRole("link", { name: /Run n/ })).toHaveLength(5);
    expect(greeting()).toContain("7 things wait for you.");
    cleanup();
    home({ ...served(), "exec.approval.list": () => ({ pending: six, more: true }) });
    needs = within(await card("Needs you"));
    expect((await needs.findByRole("link", { name: "More in the Inbox" })).getAttribute("href")).toBe("/inbox");
    expect(needs.getByText(CAPPED)).toBeTruthy();
    expect(needs.queryByText(/2 more/)).toBeNull();
    expect(greeting()).not.toMatch(/wait/);
  });

  it("never says nothing waits or runs when the tasks list is cut off, and counts nothing", async () => {
    home({
      ...served(),
      "exec.approval.list": () => ({ pending: [] }),
      "native_task.list": () => ({ tasks: [task("done", "completed")], more: true }),
    });
    const needs = within(await card("Needs you"));
    const running = within(await card("Running now"));
    expect(await needs.findByText(CAPPED)).toBeTruthy();
    expect(await running.findByText(CAPPED)).toBeTruthy();
    expect(needs.queryByText(/Nothing needs you/)).toBeNull();
    expect(running.queryByText(/No task of yours is running/)).toBeNull();
    expect(greeting()).not.toMatch(/waits? for you|Nothing needs you/);
  });

  it("does not count what waits from a cut-off tasks list", async () => {
    const work = served();
    home({ ...work, "native_task.list": () => ({ tasks: [task("t1", "needs_human")], more: true }) });
    const needs = within(await card("Needs you"));
    expect(await needs.findByRole("link", { name: /Task t1/ })).toBeTruthy();
    expect(await needs.findByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(greeting()).not.toMatch(/wait/);
  });

  it("reads approvals and tasks again on a timer while visible, and nothing while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = { pending: [approval("a/1")], tasks: [task("t2", "running", { progress_percent: 40 })] };
    const { seen } = home({
      ...served(),
      "exec.approval.list": () => ({ pending: server.pending }),
      "native_task.list": () => ({ tasks: server.tasks }),
    });
    const needs = within(await card("Needs you"));
    expect(await needs.findByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(await screen.findByText("40%")).toBeTruthy();
    server.pending = [];
    server.tasks = [task("t2", "needs_human")];
    await act(async () => void (await vi.advanceTimersByTimeAsync(APPROVALS_LIVE_RECHECK_MS)));
    expect(await needs.findByRole("link", { name: /Task t2/ })).toBeTruthy();
    expect(needs.queryByRole("link", { name: /Run a\/1/ })).toBeNull();
    expect(screen.queryByText("40%")).toBeNull();
    expect(greeting()).toContain("One thing waits for you.");
    act(() => focusManager.setFocused(false));
    const reads = seen.length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(3 * APPROVALS_LIVE_RECHECK_MS)));
    expect(seen).toHaveLength(reads);
  });

  it("reads every card again when the app is shown again", async () => {
    const { seen } = home(served());
    await screen.findByRole("link", { name: /Weekly plan/ });
    await screen.findByText("$12.50");
    await screen.findByRole("link", { name: /Run a\/1/ });
    await screen.findByText("40%");
    act(() => focusManager.setFocused(false));
    seen.length = 0;
    act(() => focusManager.setFocused(true));
    await waitFor(() =>
      expect(new Set(seen)).toEqual(new Set(["exec.approval.list", "native_task.list", "sessions.list", "usage.summary"])),
    );
  });

  it("shows a loaded approval, or its failure, while the tasks read is still under way", async () => {
    const never = () => new Promise<never>(() => {});
    home({ ...served(), "native_task.list": never });
    const needs = within(await card("Needs you"));
    expect(await needs.findByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(greeting()).not.toMatch(/wait/);
    cleanup();
    home({ ...served(), "exec.approval.list": busy, "native_task.list": never });
    const failing = within(await card("Needs you"));
    expect(await failing.findByText("Approvals couldn't load.")).toBeTruthy();
    expect(failing.queryByText(/Nothing needs you/)).toBeNull();
  });

  it("says a shared refusal, sign-in or failed refresh once, and one Try again repeats both reads", async () => {
    home({ ...served(), "exec.approval.list": denied, "native_task.list": denied });
    expect(await within(await card("Needs you")).findAllByText("You don't have access to this")).toHaveLength(1);
    cleanup();
    const expired = () => {
      throw new RpcError({ code: "UNAUTHENTICATED", message: "expired" });
    };
    home({ ...served(), "exec.approval.list": expired, "native_task.list": expired });
    expect(await within(await card("Needs you")).findAllByRole("link", { name: "Sign in again" })).toHaveLength(1);
    cleanup();
    let fail = false;
    const work = served();
    const flaky =
      (method: string): FixtureHandler =>
      (...args) =>
        fail ? broken() : work[method]!(...args);
    const { queryClient, seen } = home({
      ...work,
      "exec.approval.list": flaky("exec.approval.list"),
      "native_task.list": flaky("native_task.list"),
    });
    const needs = within(await card("Needs you"));
    await needs.findByRole("link", { name: /Run a\/1/ });
    await needs.findByRole("link", { name: /Task t1/ });
    fail = true;
    await act(async () => void (await queryClient().refetchQueries({ queryKey: ["work"] })));
    expect(await needs.findAllByText("Couldn't refresh. This may be out of date.")).toHaveLength(1);
    fail = false;
    seen.length = 0;
    fireEvent.click(needs.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(needs.queryByText(/Couldn't refresh/)).toBeNull());
    expect([...seen].sort()).toEqual(["exec.approval.list", "native_task.list"]);
  });

  it("marks what it read as possibly old once a re-read waits for a connection, and stops counting", async () => {
    const { queryClient } = home(served());
    const needs = within(await card("Needs you"));
    await needs.findByRole("link", { name: /Run a\/1/ });
    await waitFor(() => expect(greeting()).toContain("2 things wait for you."));
    act(() => onlineManager.setOnline(false));
    act(() => void queryClient().refetchQueries({ queryKey: ["work"] }));
    expect(await needs.findAllByText("You're offline. This may be out of date.")).toHaveLength(1);
    expect(needs.getByRole("link", { name: /Run a\/1/ })).toBeTruthy();
    expect(greeting()).not.toMatch(/wait/);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(needs.queryByText(/You're offline/)).toBeNull());
    expect(greeting()).toContain("2 things wait for you.");
  });

  it("tells a waiting task from an approval, and says when a task's outcome is unknown", async () => {
    home({ ...served(), "native_task.list": () => ({ tasks: [task("t1", "needs_human"), task("t9", "outcome_unknown")] }) });
    const needs = within(await card("Needs you"));
    expect((await needs.findByRole("link", { name: /Task t1/ })).textContent).toBe("taskTask t1");
    expect(needs.getByRole("link", { name: /Task t9/ }).textContent).toBe("Outcome unknownTask t9");
    expect((await needs.findByRole("link", { name: /Run a\/1/ })).textContent).toBe("approvalRun a/1");
  });

  it("starts a conversation from an empty list, in Vietnamese too", async () => {
    home({ ...served(), "sessions.list": () => ({ sessions: [] }) }, {}, "vi");
    const talks = within(await card("Trò chuyện gần đây"));
    expect((await talks.findByRole("link", { name: "Cuộc trò chuyện mới" })).getAttribute("href")).toBe("/chat/new");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("2 việc đang chờ bạn."));
  });
});
