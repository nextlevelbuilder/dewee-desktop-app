// @vitest-environment jsdom
import {
  type Availability,
  type Capabilities,
  type ConnectionState,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FeatureId,
  type FixtureHandler,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { chatReducer, initialChatState } from "./chat-reducer";
import { discardUnsettled } from "./unsettled";
import { type ChatTarget, parseRunStatus, RUN_RECHECK_FIRST_MS, RUN_RECHECK_MAX_MS, useChatSession } from "./use-chat-session";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  discardUnsettled();
  vi.useRealTimers();
});

const target: ChatTarget = { agentId: "a1", sessionKey: "agent:a1:app:direct:u_1-1", agentName: "Agent" };

/** A capability map the test can change, as a server's read does. */
function mutableCapabilities(initial: Partial<Record<FeatureId, Availability>>) {
  let map = { ...initial };
  let revision = 0;
  const listeners = new Set<() => void>();
  const capabilities: Capabilities = {
    get: (id) => map[id] ?? "gated",
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revision: () => revision,
  };
  const set = (next: Partial<Record<FeatureId, Availability>>) => {
    map = { ...next };
    revision += 1;
    for (const l of listeners) l();
  };
  return { capabilities, set };
}

const LIVE = { chat: "live", "run-status": "live" } as const;

function harness(handlers: Record<string, FixtureHandler>, caps: Partial<Record<FeatureId, Availability>> = LIVE, chatTarget = target) {
  const base = createFixtureTransport(handlers);
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  const setState = (s: ConnectionState) => {
    state = s;
    states.emit(s);
  };
  const map = mutableCapabilities(caps);
  useSession.getState().setSession({ id: "me", name: "Duy" }, null);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport,
        capabilities: map.capabilities,
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      {children}
    </RuntimeProvider>
  );
  const rendered = renderHook((t: ChatTarget) => useChatSession(t), { wrapper, initialProps: chatTarget });
  return { ...rendered, setState, setCapabilities: map.set };
}

/** Lets timers up to `ms` fire and every promise they started settle. */
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const notFound = (relayCode: string) => new RpcError({ code: "NOT_FOUND", message: "No.", details: { relayCode } });

/** A status handler answering from a list, then repeating its last answer. */
function answers(...list: (unknown | Error)[]) {
  return vi.fn(() => {
    const next = list.length > 1 ? list.shift() : list[0];
    if (next instanceof Error) throw next;
    return next;
  });
}

const RUNNING = { running: true, run_id: "r1" };
const IDLE = { running: false, run_id: null };

describe("parseRunStatus", () => {
  it("reads the relay's answer, the Gateway's and isRunning, counting only booleans", () => {
    expect(parseRunStatus({ running: true, run_id: "r1" })).toEqual({ running: true, runId: "r1" });
    expect(parseRunStatus({ running: true, run_id: null })).toEqual({ running: true });
    expect(parseRunStatus({ running: false, run_id: null })).toEqual({ running: false });
    expect(parseRunStatus({ isRunning: true, runId: "r2" })).toEqual({ running: true, runId: "r2" });
    expect(parseRunStatus({ isRunning: false })).toEqual({ running: false });
    expect(parseRunStatus({ status: "running", runId: "r3" })).toEqual({ running: true, runId: "r3" });
    expect(parseRunStatus({ status: "idle" })).toEqual({ running: false });
    // `running` decides when both flags are present.
    expect(parseRunStatus({ running: false, isRunning: true })).toEqual({ running: false });
    for (const unknown of [{ isRunning: "true" }, { running: 1 }, { running: "false" }, {}, [], null, "running", 1])
      expect(parseRunStatus(unknown), JSON.stringify(unknown)).toBeNull();
  });
});

describe("re-attaching to a run in flight", () => {
  it("asks nothing while the server does not report the status read", async () => {
    const status = answers(RUNNING);
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status }, { chat: "live" });
    await advance(0);
    act(() => setState("offline"));
    act(() => setState("connected"));
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).not.toHaveBeenCalled();
    expect(result.current.run).toBeNull();
  });

  it("shows a run it did not start, re-checks it at 5 s doubling to 30 s, and reads history once it ends", async () => {
    const status = answers(RUNNING, RUNNING, RUNNING, RUNNING, RUNNING, RUNNING, IDLE);
    const history = vi.fn(() => ({ messages: [] }));
    const send = vi.fn(() => ({ runId: "x" }));
    const { result } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
    await advance(0);
    expect(status).toHaveBeenCalledTimes(1);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
    const expectCallsAfter = async (ms: number, calls: number) => {
      await advance(ms - 1);
      expect(status).toHaveBeenCalledTimes(calls - 1);
      await advance(1);
      expect(status).toHaveBeenCalledTimes(calls);
    };
    await expectCallsAfter(RUN_RECHECK_FIRST_MS, 2);
    await expectCallsAfter(10_000, 3);
    await expectCallsAfter(20_000, 4);
    await expectCallsAfter(RUN_RECHECK_MAX_MS, 5);
    await expectCallsAfter(RUN_RECHECK_MAX_MS, 6);
    const reads = history.mock.calls.length;
    await expectCallsAfter(RUN_RECHECK_MAX_MS, 7);
    // Idle: the run is cleared and its answer read from history; nothing is sent again.
    expect(result.current.run).toBeNull();
    expect(history.mock.calls.length).toBeGreaterThan(reads);
    expect(send).not.toHaveBeenCalled();
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(7);
  });

  it.each([
    ["unsupported", notFound("unsupported")],
    ["not_found", notFound("not_found")],
    ["the flag off", new RpcError({ code: "NOT_IMPLEMENTED", message: "No.", details: { relayCode: "client_unavailable" } })],
    ["a page from an older server", new RpcError({ code: "NOT_FOUND", message: "No." })],
    ["a denial for this member", new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "forbidden" } })],
    ["a denial without a relay code", new RpcError({ code: "PERMISSION_DENIED", message: "No." })],
  ])("treats %s as off for the conversation: the followed run gives way to history and nothing asks again", async (_name, refusal) => {
    const status = answers(RUNNING, refusal);
    const history = vi.fn(() => ({ messages: [] }));
    const send = vi.fn(() => ({ runId: "x" }));
    const { result, setState } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
    await advance(0);
    const reads = history.mock.calls.length;
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(2);
    // Its end can never be seen now: the placeholder goes (the composer is free) and history shows what it wrote.
    expect(result.current.run).toBeNull();
    expect(history.mock.calls.length).toBeGreaterThan(reads);
    act(() => setState("offline"));
    act(() => setState("connected"));
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves a run this page started alone when the read is refused", async () => {
    let release: (v: unknown) => void = () => {};
    const status = vi.fn(() => new Promise((_resolve, reject) => (release = reject)));
    const send: FixtureHandler = (_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    };
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => result.current.send("xin chào"));
    await advance(0);
    await act(async () => release(notFound("unsupported")));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
  });

  it("lets a followed run give way to history once the server stops reporting the read", async () => {
    const status = answers(RUNNING);
    const history = vi.fn(() => ({ messages: [] }));
    const { result, setCapabilities } = harness({ "chat.history": history, "chat.session.status": status });
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    const reads = history.mock.calls.length;
    act(() => setCapabilities({ chat: "live" }));
    await advance(0);
    expect(result.current.run).toBeNull();
    expect(history.mock.calls.length).toBeGreaterThan(reads);
  });

  it("asks nothing for a conversation whose first read answered not found", async () => {
    const status = answers(notFound("not_found"));
    const { setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    act(() => setState("offline"));
    act(() => setState("connected"));
    await advance(RUN_RECHECK_MAX_MS);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("never clears a run on an answer it cannot read or a failed read, and keeps asking until it ends", async () => {
    for (const bad of [{ isRunning: "false" }, new RpcError({ code: "UNAVAILABLE", message: "Down." })]) {
      const status = answers(RUNNING, bad, bad, IDLE);
      const { result, unmount } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
      await advance(0);
      await advance(RUN_RECHECK_FIRST_MS);
      expect(status).toHaveBeenCalledTimes(2);
      expect(result.current.run).toMatchObject({ runId: "r1", status: "running" });
      // Backing off as for a running answer: 10 s, then 20 s.
      await advance(10_000);
      expect(status).toHaveBeenCalledTimes(3);
      expect(result.current.run).toMatchObject({ runId: "r1", status: "running" });
      await advance(20_000);
      expect(status).toHaveBeenCalledTimes(4);
      expect(result.current.run).toBeNull();
      unmount();
    }
  });

  it("waits out a rate limit before asking again", async () => {
    const limited = new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 20_000 });
    const status = answers(RUNNING, limited, RUNNING);
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(20_000 - 1);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(status).toHaveBeenCalledTimes(3);
    expect(result.current.run).toMatchObject({ runId: "r1" });
  });

  it("waits out a rate limit on the first read too, and drops that wait when the page closes", async () => {
    const limited = () => new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 20_000 });
    for (const close of [false, true]) {
      const status = answers(limited(), RUNNING);
      const { result, unmount } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
      await advance(0);
      expect(status).toHaveBeenCalledTimes(1);
      if (close) unmount();
      await advance(20_000 - 1);
      expect(status).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(status).toHaveBeenCalledTimes(close ? 1 : 2);
      if (!close) {
        expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
        unmount();
      }
    }
  });

  it("asks at once after stopping a run it did not start, and frees the composer when it ended", async () => {
    const status = answers(RUNNING, IDLE);
    const abort = vi.fn(() => ({ aborted: true }));
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.abort": abort });
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    await act(async () => result.current.stop());
    await advance(0);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toBeNull();
  });

  it("drops a late idle answer once this page started its own run", async () => {
    let release: (v: unknown) => void = () => {};
    const status = vi.fn(() => new Promise((resolve) => (release = resolve)));
    const send: FixtureHandler = (_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    };
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    expect(status).toHaveBeenCalledTimes(1);
    // While the first read is out, this page sends and its own run starts.
    act(() => result.current.send("xin chào"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
    // The read asked before that run existed answers idle: it is about no run on screen now.
    await act(async () => release(IDLE));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
  });

  it("stops following on a switch to another conversation, on going offline and when the entry goes away", async () => {
    const status = answers(RUNNING);
    const { rerender, setState, setCapabilities } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    // Offline: no re-check while away.
    act(() => setState("offline"));
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status).toHaveBeenCalledTimes(1);
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    // The server stops reporting the entry: the timer stops with it.
    act(() => setCapabilities({ chat: "live" }));
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status).toHaveBeenCalledTimes(2);
    // Reported again: it reads at once and follows the run from a fresh 5 s.
    act(() => setCapabilities(LIVE));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(3);
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(4);
    const before = status.mock.calls.length;
    // Another conversation: the first one's timer never fires for it.
    rerender({ ...target, sessionKey: "agent:a1:app:direct:u_1-2" });
    await advance(0);
    const calls = status.mock.calls.map((c) => (c as unknown as [{ sessionKey: string }])[0]?.sessionKey);
    expect(calls.slice(before).every((k) => k === "agent:a1:app:direct:u_1-2")).toBe(true);
  });

  it("never follows a run this page started, whose own stream reports its end", async () => {
    const status = answers(IDLE);
    const send: FixtureHandler = (_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    };
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => result.current.send("xin chào"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(1);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
  });

  it("drops an answer about the conversation the person just left", async () => {
    const first = target.sessionKey;
    const second = "agent:a1:app:direct:u_1-2";
    let release: (v: unknown) => void = () => {};
    const status = vi.fn((params: unknown) =>
      (params as { sessionKey: string }).sessionKey === first ? new Promise((resolve) => (release = resolve)) : IDLE,
    );
    const { result, rerender } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    rerender({ ...target, sessionKey: second });
    await advance(0);
    // The first conversation's read answers running only now: the second one shows no run of it.
    await act(async () => release(RUNNING));
    await advance(0);
    expect(result.current.run).toBeNull();
    await advance(RUN_RECHECK_MAX_MS);
    expect(status.mock.calls.filter((c) => (c[0] as { sessionKey: string }).sessionKey === first)).toHaveLength(1);
  });

  it("stops its timer when the page closes", async () => {
    const status = answers(RUNNING);
    const { unmount } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    unmount();
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("marks only a run the server reported as resumed", () => {
    const resumed = chatReducer(initialChatState, { type: "resume", runId: "r1" });
    expect(resumed.run).toMatchObject({ runId: "r1", resumed: true });
  });
});
