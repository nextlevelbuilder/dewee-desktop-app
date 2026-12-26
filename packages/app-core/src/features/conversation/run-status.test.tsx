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
import { type AppStatusEvent, INITIAL_APP_STATUS, reduceAppStatus, withAppStatus } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import { type SignInAdapter, SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { type ChatState, chatReducer, initialChatState, type RunState } from "./chat-reducer";
import { scopeOf } from "./scope";
import { discardUnsettled } from "./unsettled";
import {
  type ChatTarget,
  OUTBOX_RUN_UNKNOWN_MS,
  OUTBOX_STATUS_WAIT_MS,
  parseRunStatus,
  RUN_RECHECK_FIRST_MS,
  RUN_RECHECK_MAX_MS,
  useChatSession,
} from "./use-chat-session";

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

function harness(
  handlers: Record<string, FixtureHandler>,
  caps: Partial<Record<FeatureId, Availability>> = LIVE,
  chatTarget = target,
  wrap: (t: Transport) => Transport = (t) => t,
  adapter?: SignInAdapter,
) {
  const base = createFixtureTransport(handlers);
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const transport = wrap({ ...base, state: () => state, onState: (l) => states.on(l) });
  const setState = (s: ConnectionState) => {
    state = s;
    states.emit(s);
  };
  const map = mutableCapabilities(caps);
  if (adapter) useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  else useSession.getState().setSession({ id: "me", name: "Duy" }, null);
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
      {adapter ? <SignInAdapterProvider adapter={adapter}>{children}</SignInAdapterProvider> : children}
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
    for (const status of ["completed", "failed", "cancelled"]) expect(parseRunStatus({ status }), status).toEqual({ running: false });
    // `running` decides when both flags are present.
    expect(parseRunStatus({ running: false, isRunning: true })).toEqual({ running: false });
    for (const unknown of [{ isRunning: "true" }, { running: 1 }, { running: "false" }, {}, [], null, "running", 1])
      expect(parseRunStatus(unknown), JSON.stringify(unknown)).toBeNull();
  });

  it("takes a status it does not know for unknown, whatever the flag beside it says", () => {
    for (const status of ["queued", "starting", "idle", "", "COMPLETED", "toString"])
      for (const beside of [{}, { running: false }])
        expect(parseRunStatus({ status, ...beside }), JSON.stringify({ status, ...beside })).toBeNull();
    expect(parseRunStatus({ status: "queued", running: true })).toEqual({ running: true });
  });

  it("reads how the last run ended, and ignores one it does not understand without losing the answer", () => {
    const ended = {
      run_id: "r1",
      outcome: "failed",
      recovery_code: "made_up",
      recovery_action: "made_up",
      ended_at: "2026-01-01T00:00:00Z",
    };
    expect(parseRunStatus({ ...IDLE, last_run: ended })).toEqual({ running: false, lastRun: { runId: "r1", outcome: "failed" } });
    for (const last_run of [
      null,
      "failed",
      [],
      {},
      { ...ended, run_id: "" },
      { ...ended, run_id: 1 },
      { ...ended, outcome: "expired" },
      { run_id: "r1" },
    ])
      expect(parseRunStatus({ ...IDLE, last_run }), JSON.stringify(last_run)).toEqual({ running: false });
    expect(parseRunStatus({ ...RUNNING, last_run: ended })).toEqual({ running: true, runId: "r1" });
  });
});

describe("re-attaching to a run in flight", () => {
  it("keeps the run and holds waiting messages while the status is one it does not know, asking on under the backoff", async () => {
    const status = answers(RUNNING, { status: "queued", running: false }, { status: "queued", running: false }, IDLE);
    const send = vi.fn(() => ({ runId: "r2" }));
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => setState("offline"));
    act(() => result.current.send("next"));
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running" });
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(3);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running" });
    expect(send).not.toHaveBeenCalled();
    await advance(RUN_RECHECK_FIRST_MS * 2);
    expect(status).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(1);
  });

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

  it("reads the followed run's answer from history at once when the server reports another run, and follows that one", async () => {
    const status = answers(RUNNING, { running: true, run_id: "r2" }, IDLE);
    const history = vi.fn(() => ({ messages: [] }));
    const send = vi.fn(() => ({ runId: "x" }));
    const { result } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
    const reads = history.mock.calls.length;
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(2);
    // r1 ended: its answer is read now, not only once r2 ends, and the placeholder follows r2.
    // The other read learns where r2's turn begins, as for every run first seen here.
    expect(history.mock.calls.length).toBe(reads + 2);
    expect(result.current.run).toMatchObject({ runId: "r2", status: "running", resumed: true });
    // r2 is followed from a fresh backoff, and its end clears the run like any other.
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(3);
    expect(result.current.run).toBeNull();
    expect(history.mock.calls.length).toBe(reads + 3);
    expect(send).not.toHaveBeenCalled();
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

  for (const outcome of ["succeeds", "fails"]) {
    it.each(["another room", "another user", "a newer run"])(`ignores a Stop that ${outcome} after switching to %s`, async (next) => {
      let finish: () => void = () => {};
      const pending = new Promise<void>((resolve, reject) => {
        finish = outcome === "succeeds" ? resolve : () => reject(new Error("Could not stop"));
      });
      // A different account may even be following a run with the same id.
      const runId = next === "another user" ? "r1" : "r2";
      const status = answers(RUNNING, { running: true, run_id: runId }, IDLE);
      const { result, rerender } = harness({
        "chat.history": () => ({ messages: [] }),
        "chat.session.status": status,
        "chat.abort": () => pending,
      });
      await advance(0);
      act(() => {
        void result.current.stop();
      });
      expect(result.current.run).toMatchObject({ runId: "r1", status: "stopping" });

      if (next === "another room") rerender({ ...target, sessionKey: "agent:a1:app:direct:u_1-2" });
      if (next === "another user") act(() => useSession.getState().setSession({ id: "other", name: "Lan" }, null));
      await advance(next === "a newer run" ? RUN_RECHECK_FIRST_MS : 0);
      expect(result.current.run).toMatchObject({ runId, status: "running" });
      await act(async () => finish());
      await advance(0);
      expect(status).toHaveBeenCalledTimes(2);
      expect(result.current.run).toMatchObject({ runId, status: "running" });
      expect(result.current.stopError).toBe(false);
    });
  }

  it.each(["the first id", "verification", "another start"])("matches a pending Stop to its own run after %s", async (change) => {
    const fake = createFakeAdapter();
    let emitRun: (event: string, payload: unknown) => void = () => {};
    let fail: () => void = () => {};
    const { result } = harness(
      {
        "chat.history": () => ({ messages: [] }),
        "chat.session.status": () => IDLE,
        "chat.send": (_params, emit) => {
          emitRun = emit;
          emit("agent", { type: "run.started", sessionKey: target.sessionKey });
          return {};
        },
        "chat.abort": () =>
          new Promise((_resolve, reject) => {
            fail = () => reject(new Error("Could not stop"));
          }),
      },
      LIVE,
      target,
      undefined,
      fake.adapter,
    );
    await advance(0);
    act(() => result.current.send("xin chào"));
    await advance(0);
    act(() => {
      void result.current.stop();
    });
    expect(result.current.run?.status).toBe("stopping");
    act(() => {
      if (change === "verification") fake.setSession({ status: "signed-in", account: TEST_ACCOUNT });
      else if (change === "another start") emitRun("agent", { type: "run.started", sessionKey: target.sessionKey });
      else emitRun("agent", { type: "chunk", sessionKey: target.sessionKey, runId: "r1", payload: { content: "Chào" } });
    });
    if (change === "the first id") expect(result.current.run?.runId).toBe("r1");
    await act(async () => fail());
    expect(result.current.run?.status).toBe("running");
    expect(result.current.stopError).toBe(change !== "another start");
  });

  it("offers Stop again when it fails for the current run and clears the error after retry", async () => {
    const { result } = harness({
      "chat.history": () => ({ messages: [] }),
      "chat.session.status": answers(RUNNING, IDLE),
      "chat.abort": answers(new Error("Could not stop"), { aborted: true }),
    });
    await advance(0);
    await act(() => result.current.stop());
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running" });
    expect(result.current.stopError).toBe(true);
    await act(() => result.current.stop());
    await advance(0);
    expect(result.current.run).toBeNull();
    expect(result.current.stopError).toBe(false);
  });

  it("still checks the stopped run when the same conversation finishes verification", async () => {
    const fake = createFakeAdapter();
    let finish: () => void = () => {};
    const { result } = harness(
      {
        "chat.history": () => ({ messages: [] }),
        "chat.session.status": answers(RUNNING, IDLE),
        "chat.abort": () => new Promise<void>((resolve) => (finish = resolve)),
      },
      LIVE,
      target,
      undefined,
      fake.adapter,
    );
    await advance(0);
    act(() => {
      void result.current.stop();
    });
    act(() => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT }));
    expect(result.current.run?.status).toBe("stopping");
    await act(async () => finish());
    await advance(0);
    expect(result.current.run).toBeNull();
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
    expect(before).toBe(4);
    // Another conversation: the first one's timer (due 10 s on) never fires for it.
    rerender({ ...target, sessionKey: "agent:a1:app:direct:u_1-2" });
    await advance(RUN_RECHECK_MAX_MS * 2);
    const calls = status.mock.calls.map((c) => (c as unknown as [{ sessionKey: string }])[0]?.sessionKey);
    expect(calls.slice(0, before).every((k) => k === target.sessionKey)).toBe(true);
    expect(calls.slice(before).length).toBeGreaterThan(0);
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

  it("replaces a finished run on screen with the one the server reports, never an active one", () => {
    const withRun = (status: RunState["status"]): ChatState => ({
      ...initialChatState,
      run: { runId: "old", status, text: "", thinking: false, tools: [] },
    });
    for (const finished of ["failed", "cancelled"] as const)
      expect(chatReducer(withRun(finished), { type: "resume", runId: "r1" }).run).toMatchObject({
        runId: "r1",
        status: "running",
        resumed: true,
      });
    for (const active of ["running", "retrying", "stopping"] as const) {
      const state = withRun(active);
      expect(chatReducer(state, { type: "resume", runId: "r1" })).toBe(state);
    }
  });

  it("follows a run that was cut off here and is still running after a reconnect", async () => {
    const status = answers(IDLE, RUNNING);
    const send: FixtureHandler = (_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      emit("agent", { type: "run.failed", runId: "mine", sessionKey: target.sessionKey, agentId: "a1", payload: { error: "lost" } });
      return { runId: "mine" };
    };
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => result.current.send("xin chào"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "failed" });
    act(() => setState("offline"));
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
  });

  it("asks once per opening of a conversation", async () => {
    const second = "agent:a1:app:direct:u_1-2";
    const status = answers(IDLE);
    const { rerender } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    expect(status).toHaveBeenCalledTimes(1);
    rerender({ ...target, sessionKey: second });
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status).toHaveBeenCalledTimes(2);
    expect((status.mock.calls[1] as unknown[] | undefined)?.[0]).toMatchObject({ sessionKey: second });
    rerender(target);
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("asks once when the conversation's owner moves to a verified key on the same account", async () => {
    const fake = createFakeAdapter();
    const status = answers(IDLE);
    const { result } = harness(
      { "chat.history": () => ({ messages: [] }), "chat.session.status": status },
      LIVE,
      target,
      undefined,
      fake.adapter,
    );
    await advance(0);
    const before = result.current;
    expect(status).toHaveBeenCalledTimes(1);
    act(() => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT }));
    await advance(RUN_RECHECK_MAX_MS * 2);
    // The owner was retagged (verification finished), not a new opening.
    expect(result.current).not.toBe(before);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("never lets a refusal that answers after the person left stick to the conversation", async () => {
    const second = "agent:a1:app:direct:u_1-2";
    let refuse: (e: unknown) => void = () => {};
    const status = vi.fn((params: unknown) => {
      if ((params as { sessionKey: string }).sessionKey === second) return IDLE;
      return status.mock.calls.length === 1 ? new Promise((_resolve, reject) => (refuse = reject)) : IDLE;
    });
    // A transport that cannot cancel: the late answer still arrives.
    const deaf = (t: Transport): Transport => ({ ...t, request: (m, p, o) => t.request(m, p, { ...o, signal: undefined }) });
    const { rerender } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status }, LIVE, target, deaf);
    const askedOfFirst = () => status.mock.calls.filter((c) => (c[0] as { sessionKey: string }).sessionKey === target.sessionKey).length;
    await advance(0);
    rerender({ ...target, sessionKey: second });
    await advance(0);
    await act(async () => refuse(notFound("not_found")));
    await advance(0);
    rerender(target);
    await advance(0);
    expect(askedOfFirst()).toBe(2);
  });

  it("cancels a follow-up read in flight when the person leaves", async () => {
    const signals: AbortSignal[] = [];
    const status = vi.fn((_params: unknown, _emit: unknown, options?: { signal?: AbortSignal }) => {
      if (status.mock.calls.length === 1) return RUNNING;
      if (options?.signal) signals.push(options.signal);
      return new Promise(() => {});
    });
    const { rerender } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status as FixtureHandler });
    await advance(0);
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(false);
    rerender({ ...target, sessionKey: "agent:a1:app:direct:u_1-2" });
    await advance(0);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("asks again when the first answer came for a run of this page that ended meanwhile", async () => {
    let release: (v: unknown) => void = () => {};
    let emitAgent: (event: string, payload: unknown) => void = () => {};
    const down = new RpcError({ code: "UNAVAILABLE", message: "Down." });
    const status = vi.fn(() => {
      const n = status.mock.calls.length;
      if (n === 1) throw down;
      if (n === 2) return new Promise((resolve) => (release = resolve));
      return IDLE;
    });
    const send: FixtureHandler = (_params, emit) => {
      emitAgent = emit;
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    };
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    await advance(RUN_RECHECK_FIRST_MS - 1_000);
    act(() => result.current.send("xin chào"));
    await advance(1_000);
    // Asked while this page's run was on screen; that run ends before the answer comes.
    expect(status).toHaveBeenCalledTimes(2);
    act(() => emitAgent("agent", { type: "run.completed", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" }));
    await act(async () => release(IDLE));
    await advance(0);
    expect(result.current.run).toBeNull();
    await advance(10_000);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("asks again when a conversation whose read was refused is reopened", async () => {
    const second = "agent:a1:app:direct:u_1-2";
    const status = vi.fn((params: unknown) => {
      if ((params as { sessionKey: string }).sessionKey === second) return IDLE;
      throw notFound("not_found");
    });
    const { rerender, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    const askedOfFirst = () => status.mock.calls.filter((c) => (c[0] as { sessionKey: string }).sessionKey === target.sessionKey).length;
    await advance(0);
    expect(askedOfFirst()).toBe(1);
    // While it stays open, a refusal holds.
    act(() => setState("offline"));
    act(() => setState("connected"));
    await advance(RUN_RECHECK_MAX_MS);
    expect(askedOfFirst()).toBe(1);
    rerender({ ...target, sessionKey: second });
    await advance(0);
    rerender(target);
    await advance(0);
    expect(askedOfFirst()).toBe(2);
  });

  it("asks again at 5 s, doubling, when the first read fails or cannot be read", async () => {
    const down = new RpcError({ code: "UNAVAILABLE", message: "Down." });
    const status = answers(down, { running: "yes" }, RUNNING);
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    expect(status).toHaveBeenCalledTimes(1);
    expect(result.current.run).toBeNull();
    await advance(RUN_RECHECK_FIRST_MS - 1);
    expect(status).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(10_000 - 1);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(status).toHaveBeenCalledTimes(3);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
  });

  it("pauses asking again after a failed first read while offline, and asks once on coming back", async () => {
    const down = new RpcError({ code: "UNAVAILABLE", message: "Down." });
    const status = answers(down, down, RUNNING);
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    act(() => setState("offline"));
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status).toHaveBeenCalledTimes(1);
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    // Failed again: the 5 s backoff starts over.
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(3);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
  });

  it("asks again after failed first reads at most 30 s apart", async () => {
    const down = new RpcError({ code: "UNAVAILABLE", message: "Down." });
    const status = answers(down, down, down, down, down, down, RUNNING);
    harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await advance(0);
    let calls = 1;
    for (const gap of [5_000, 10_000, 20_000, RUN_RECHECK_MAX_MS, RUN_RECHECK_MAX_MS, RUN_RECHECK_MAX_MS]) {
      await advance(gap - 1);
      expect(status).toHaveBeenCalledTimes(calls);
      await advance(1);
      expect(status).toHaveBeenCalledTimes(++calls);
    }
  });

  it("stops asking again after a failed first read once this page starts its own run", async () => {
    const status = answers(new RpcError({ code: "UNAVAILABLE", message: "Down." }));
    const send: FixtureHandler = (_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    };
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => result.current.send("xin chào"));
    await advance(RUN_RECHECK_MAX_MS * 3);
    // The retry already due goes out once; nothing follows it.
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
  });
});

describe("messages waiting for a connection and a run in flight", () => {
  /** Opens connected and idle, then queues one message while offline. */
  async function queuedWhileOffline(status: FixtureHandler, caps?: Partial<Record<FeatureId, Availability>>) {
    const send = vi.fn(() => ({ runId: "mine" }));
    const rendered = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send }, caps);
    await advance(0);
    act(() => rendered.setState("offline"));
    act(() => rendered.result.current.send("hello"));
    expect(rendered.result.current.messages.at(-1)?.delivery).toBe("queued");
    return { ...rendered, send };
  }

  it("holds them on reconnect while the server reports a run, and sends each once after it ends", async () => {
    const status = answers(IDLE, RUNNING, RUNNING, IDLE);
    const { result, setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    expect(send).not.toHaveBeenCalled();
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
    await advance(RUN_RECHECK_FIRST_MS * 2);
    expect(status).toHaveBeenCalledTimes(4);
    expect(result.current.run).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages.at(-1)?.delivery).toBe("sent");
    await advance(RUN_RECHECK_MAX_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends them once the reconnect read reports no run", async () => {
    const status = answers(IDLE, IDLE);
    const { setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    expect(send).not.toHaveBeenCalled();
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends them at once when the status read is not reported", async () => {
    const status = answers(IDLE);
    const { setState, send } = await queuedWhileOffline(status, { chat: "live" });
    act(() => setState("connected"));
    await advance(0);
    expect(status).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends them at once when the reconnect read is refused or fails", async () => {
    for (const answer of [notFound("unsupported"), new Error("socket closed")]) {
      const status = answers(IDLE, answer);
      const { setState, send, unmount } = await queuedWhileOffline(status);
      act(() => setState("connected"));
      await advance(0);
      expect(send).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("holds them on the opening read when that read was cut off by going offline", async () => {
    let call = 0;
    // The opening read never answers before the connection drops; once back, it is asked again.
    const status = vi.fn(() => (call++ === 0 ? new Promise(() => {}) : RUNNING));
    const send = vi.fn(() => ({ runId: "mine" }));
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => setState("offline"));
    act(() => result.current.send("hello"));
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("releases a hold once when its bound and a late answer both arrive, so the next reconnect still holds", async () => {
    let call = 0;
    const late = (value: unknown, ms: number) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
    const status = vi.fn(() => {
      call += 1;
      if (call === 1) return IDLE;
      if (call === 2) return late(IDLE, OUTBOX_STATUS_WAIT_MS + 1_000);
      return RUNNING;
    });
    const { result, setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    await advance(OUTBOX_STATUS_WAIT_MS);
    expect(send).toHaveBeenCalledTimes(1);
    // The late answer arrives after the bound already released this hold.
    await advance(1_000);
    act(() => setState("offline"));
    act(() => result.current.send("again"));
    act(() => setState("connected"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a followed run whose status reads all fail, once they have failed for the bound", async () => {
    const status = answers(IDLE, RUNNING, new Error("socket closed"));
    const { result, setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    // The first follow-up read fails; from then on every read fails.
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(3);
    await advance(OUTBOX_RUN_UNKNOWN_MS - 1);
    expect(send).not.toHaveBeenCalled();
    // The run is still shown as running (an unreadable status never ends it), but the outbox goes.
    await advance(1);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting for a followed run while its status reads answer, even after a failed one", async () => {
    const status = answers(IDLE, RUNNING, new Error("socket closed"), RUNNING);
    const { setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    await advance(0);
    await advance(RUN_RECHECK_FIRST_MS + 10_000);
    expect(status).toHaveBeenCalledTimes(4);
    await advance(OUTBOX_RUN_UNKNOWN_MS * 2);
    expect(send).not.toHaveBeenCalled();
  });

  it("holds them for an unanswered read only up to its bound", async () => {
    let call = 0;
    const status = vi.fn(() => (call++ === 0 ? IDLE : new Promise(() => {})));
    const { setState, send } = await queuedWhileOffline(status);
    act(() => setState("connected"));
    await advance(OUTBOX_STATUS_WAIT_MS - 1);
    expect(send).not.toHaveBeenCalled();
    await advance(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("status reads through the app's transport wrapper", () => {
  const wrapped = (events: AppStatusEvent[]) => (t: Transport) =>
    withAppStatus(t, { dispatch: (e) => events.push(e), getStatus: () => ({ unsupported: null }), now: () => 1_000 });
  const fold = (events: AppStatusEvent[]) => events.reduce(reduceAppStatus, INITIAL_APP_STATUS);

  it("waits only on its own backoff, and never raises the rate-limit banner or marks chat degraded", async () => {
    const limited = new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 2_000 });
    const down = new RpcError({ code: "UNAVAILABLE", message: "Down.", retryable: true });
    const status = answers(RUNNING, limited, down, RUNNING);
    const events: AppStatusEvent[] = [];
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status }, LIVE, target, wrapped(events));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    await advance(RUN_RECHECK_FIRST_MS);
    expect(status).toHaveBeenCalledTimes(2);
    // The wrapper would have asked again after the server's 2 s; the hook keeps its own 5 s.
    await advance(2_000);
    expect(status).toHaveBeenCalledTimes(2);
    await advance(3_000);
    expect(status).toHaveBeenCalledTimes(3);
    // A failed read is not retried by the wrapper either: the next read is the hook's, 10 s on.
    await advance(10_000 - 1);
    expect(status).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(status).toHaveBeenCalledTimes(4);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    expect(events.some((e) => e.type === "rate-limited" || e.type === "request-failed")).toBe(false);
    const app = fold(events);
    expect(app.rateLimit).toBeNull();
    expect(app.degraded.chat).toBeUndefined();
  });

  it("cancels the read in flight on a switch to another conversation", async () => {
    const second = "agent:a1:app:direct:u_1-2";
    const signals: AbortSignal[] = [];
    const status = vi.fn((params: unknown, _emit: unknown, options?: { signal?: AbortSignal }) => {
      if ((params as { sessionKey: string }).sessionKey === second) return IDLE;
      if (options?.signal) signals.push(options.signal);
      return new Promise(() => {});
    });
    const events: AppStatusEvent[] = [];
    const { result, rerender } = harness(
      { "chat.history": () => ({ messages: [] }), "chat.session.status": status as FixtureHandler },
      LIVE,
      target,
      wrapped(events),
    );
    await advance(0);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    rerender({ ...target, sessionKey: second });
    await advance(0);
    expect(signals[0]?.aborted).toBe(true);
    await advance(RUN_RECHECK_MAX_MS * 2);
    expect(status.mock.calls.filter((c) => (c[0] as { sessionKey: string }).sessionKey === target.sessionKey)).toHaveLength(1);
    expect(result.current.run).toBeNull();
    expect(events.some((e) => e.type === "request-failed")).toBe(false);
  });
});

describe("how a run in flight ends for a page that re-attached to it", () => {
  const ANSWER = "Câu trả lời đầy đủ.";
  const answered = {
    messages: [
      { role: "user", content: "Viết dài" },
      { role: "assistant", content: ANSWER, agentId: "a1" },
    ],
  };
  const shows = (messages: { author: { kind: string }; text: string }[]) =>
    messages.some((m) => m.author.kind === "agent" && m.text === ANSWER);

  it("shows the answer of a run that ended while the page was offline once it reconnects, and sends nothing again", async () => {
    const status = answers(RUNNING, IDLE);
    let done = false;
    const history = vi.fn(() => (done ? answered : { messages: [{ role: "user", content: "Viết dài" }] }));
    const send = vi.fn(() => ({ runId: "x" }));
    const { result, setState } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
    act(() => setState("offline"));
    // The run ends on the server while this page is away; nothing is asked meanwhile.
    done = true;
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(1);
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toBeNull();
    expect(shows(result.current.messages)).toBe(true);
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it("settles a run this page started, cut off and ended while offline, from history without sending it again", async () => {
    const status = answers(IDLE);
    let done = false;
    const history = vi.fn(() => (done ? answered : { messages: [] }));
    const send = vi.fn<FixtureHandler>((_params, emit) => {
      emit("agent", { type: "run.started", runId: "mine", sessionKey: target.sessionKey, agentId: "a1" });
      return { runId: "mine" };
    });
    const { result, setState } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
    await advance(0);
    act(() => result.current.send("Viết dài"));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "mine", status: "running" });
    // The stream is lost; the run finishes on the server before the page is back.
    act(() => setState("offline"));
    done = true;
    await advance(RUN_RECHECK_MAX_MS);
    act(() => setState("connected"));
    await advance(0);
    expect(status).toHaveBeenCalledTimes(2);
    expect(result.current.run).toBeNull();
    expect(shows(result.current.messages)).toBe(true);
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["failed", { type: "run.failed", payload: { error: "Provider down." } }, { status: "failed", error: "Provider down." }],
    ["cancelled", { type: "run.cancelled" }, { status: "cancelled" }],
  ])("shows a followed run the stream reports %s as such, stops asking and sends nothing", async (_name, event, shown) => {
    let emitAgent: (event: string, payload: unknown) => void = () => {};
    const status = vi.fn<FixtureHandler>((_params, emit) => {
      emitAgent = emit;
      return RUNNING;
    });
    const send = vi.fn(() => ({ runId: "x" }));
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
    act(() => emitAgent("agent", { ...event, runId: "r1", sessionKey: target.sessionKey, agentId: "a1" }));
    await advance(0);
    expect(result.current.run).toMatchObject({ runId: "r1", ...shown });
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(status).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled", "completed"])(
    "takes a run the server names %s for ended: the answer comes from history and nothing is sent again",
    async (ended) => {
      const status = answers(RUNNING, { status: ended });
      const history = vi.fn(() => ({ messages: [] }));
      const send = vi.fn(() => ({ runId: "x" }));
      const { result } = harness({ "chat.history": history, "chat.session.status": status, "chat.send": send });
      await advance(0);
      expect(result.current.run).toMatchObject({ runId: "r1", resumed: true });
      const reads = history.mock.calls.length;
      await advance(RUN_RECHECK_FIRST_MS);
      expect(status).toHaveBeenCalledTimes(2);
      expect(result.current.run).toBeNull();
      expect(history.mock.calls.length).toBeGreaterThan(reads);
      await advance(RUN_RECHECK_MAX_MS * 3);
      expect(status).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    },
  );

  const switches = [
    ["workspace", () => useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws-b", name: "B" })],
    ["account", () => useSession.getState().setSession({ id: "other", name: "Lan" }, null)],
  ] as const;
  /** The owner the harness starts under, before any switch. */
  const startScope = () => scopeOf({ user: { id: "me", name: "Duy" }, workspace: null });

  it.each(switches)(
    "stops following the previous owner's run once the %s changes, and asks only for the new one",
    async (_name, change) => {
      const before = startScope();
      const asked: string[] = [];
      const status = vi.fn(() => {
        const scope = scopeOf(useSession.getState());
        asked.push(scope);
        return scope === before ? RUNNING : IDLE;
      });
      const send = vi.fn(() => ({ runId: "x" }));
      const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status, "chat.send": send });
      await advance(0);
      expect(result.current.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
      act(change);
      await advance(0);
      // The run belongs to the previous owner: it is not shown, and its follow-up reads never go out.
      expect(result.current.run).toBeNull();
      await advance(RUN_RECHECK_MAX_MS * 3);
      expect(asked.filter((s) => s === before)).toHaveLength(1);
      expect(asked.filter((s) => s !== before)).toHaveLength(1);
      expect(result.current.run).toBeNull();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(switches)("ignores a running answer asked before the %s changed that arrives after it", async (_name, change) => {
    const before = startScope();
    let release: (v: unknown) => void = () => {};
    const status = vi.fn(() => (scopeOf(useSession.getState()) === before ? new Promise((resolve) => (release = resolve)) : IDLE));
    // A transport that cannot cancel: the late answer still arrives.
    const deaf = (t: Transport): Transport => ({ ...t, request: (m, p, o) => t.request(m, p, { ...o, signal: undefined }) });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status }, LIVE, target, deaf);
    await advance(0);
    expect(status).toHaveBeenCalledTimes(1);
    act(change);
    await advance(0);
    await act(async () => release(RUNNING));
    await advance(0);
    expect(result.current.run).toBeNull();
    await advance(RUN_RECHECK_MAX_MS * 3);
    expect(result.current.run).toBeNull();
    expect(status).toHaveBeenCalledTimes(2);
  });
});
