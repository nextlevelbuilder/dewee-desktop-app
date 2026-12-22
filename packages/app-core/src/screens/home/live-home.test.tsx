// @vitest-environment jsdom
import { createFixtureTransport, createServerCapabilities, type FixtureHandler, type Locale, RpcError } from "@dewee/core";
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  stubMatchMedia,
  TEST_ACCOUNT,
} from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import HomeScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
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
    expect(await needs.findByText("You don't have access to this")).toBeTruthy();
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

  it("shows five things that wait and says how many more the Inbox holds, without a count for a cut-off list", async () => {
    home({ ...served(), "exec.approval.list": () => ({ pending: Array.from({ length: 6 }, (_, i) => approval(`n${i}`)), more: true }) });
    const needs = within(await card("Needs you"));
    expect(await needs.findAllByRole("link", { name: /Run n/ })).toHaveLength(5);
    expect(needs.getByRole("link", { name: "2 more in the Inbox" }).getAttribute("href")).toBe("/inbox");
    expect(screen.getByRole("heading", { level: 1 }).textContent).not.toMatch(/wait/);
  });

  it("starts a conversation from an empty list, in Vietnamese too", async () => {
    home({ ...served(), "sessions.list": () => ({ sessions: [] }) }, {}, "vi");
    const talks = within(await card("Trò chuyện gần đây"));
    expect((await talks.findByRole("link", { name: "Cuộc trò chuyện mới" })).getAttribute("href")).toBe("/chat/new");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("2 việc đang chờ bạn."));
  });
});
