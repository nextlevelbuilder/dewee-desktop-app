// @vitest-environment jsdom
import {
  type Capabilities,
  type ConnectionState,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  mapHistory,
  memoryStorage,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { followRun } from "./followed-run";
import { MessageList } from "./message-list";
import { discardUnsettled } from "./unsettled";
import { type ChatSession, RUN_RECHECK_FIRST_MS, useChatSession } from "./use-chat-session";
import { announceSignOut, verifiedKey } from "./verified-key";

const target = { agentId: "a1", sessionKey: "agent:a1:app:direct:u_1-1", agentName: "Scout", ownSession: true };
const OWNER = verifiedKey(TEST_ACCOUNT, JSON.stringify([target.agentId, target.sessionKey]));

/** What the server holds: tests change it between one page and the next. */
let rows: Record<string, unknown>[];
let status: unknown;
let emit: (event: Record<string, unknown>) => void;
let chat: ChatSession;
/** What the ids of runs started by a send begin with. */
let newer: string;
const asked = vi.fn();
const sent = vi.fn();

const turn = (n: number, role: string, content: string) => ({ id: `m${n}`, role, content, created_at: `2026-01-01T00:0${n}:00Z` });
const RUNNING = { running: true, run_id: "r1" };
const IDLE = { running: false, run_id: null };
const ended = (outcome: string, run_id = "r1") => ({ ...IDLE, last_run: { run_id, outcome, ended_at: "2026-01-01T00:09:00Z" } });

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  rows = [turn(0, "user", "old question"), turn(1, "assistant", "old answer"), turn(2, "user", "new question")];
  status = RUNNING;
  newer = "r";
});

afterEach(() => {
  cleanup();
  discardUnsettled();
  vi.clearAllMocks();
  vi.useRealTimers();
});

/** Lets timers up to `ms` fire, then what they started settle. */
const advance = async (ms: number) => {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
  await act(async () => vi.advanceTimersByTimeAsync(10));
};

function Screen() {
  chat = useChatSession(target);
  return (
    <MessageList
      messages={chat.messages}
      run={chat.run}
      agentName="Scout"
      names={[]}
      handlers={{} as never}
      onRetryRun={chat.retryRun}
      onDismissRun={chat.dismissRun}
      label="Conversation"
    />
  );
}

/** Opens the page. The state of one opened before is gone, as after a reload; the tab's storage stays. */
async function open({ verified = true, handlers = {} as Record<string, FixtureHandler>, locale = "en" as "en" | "vi" } = {}) {
  cleanup();
  const base = createFixtureTransport({
    "chat.history": () => mapHistory({ messages: rows }),
    "chat.session.status": () => {
      asked();
      return status;
    },
    "chat.send": (params, out) => {
      const { message } = params as { message: string };
      sent(message);
      emit = (event) => out("agent", { sessionKey: target.sessionKey, ...event });
      emit({ type: "run.started", runId: `${newer}${sent.mock.calls.length}` });
      return {};
    },
    ...handlers,
  });
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const capabilities: Capabilities = {
    get: (id) => (id === "chat" || id === "run-status" ? "live" : "gated"),
    subscribe: () => () => {},
    revision: () => 0,
  };
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const fake = createFakeAdapter({}, verified ? { status: "signed-in", account: TEST_ACCOUNT } : { status: "signed-out" });
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: { ...base, state: () => state, onState: (l) => states.on(l) },
        capabilities,
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: () => {},
      }}
    >
      <SignInAdapterProvider adapter={fake.adapter}>
        <Screen />
      </SignInAdapterProvider>
    </RuntimeProvider>,
  );
  await advance(0);
  return {
    verify: () => act(() => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT })),
    connection(next: ConnectionState) {
      act(() => {
        state = next;
        states.emit(next);
      });
    },
  };
}

const failure = () => screen.queryByRole("alert");
const stopped = () => screen.queryByText(/won't continue this answer/);

describe("an answer that ended while the page was away", () => {
  it("shows a failed one after a reload as if seen live, without the server's words, and asks again once per press", async () => {
    await open();
    expect(chat.run).toMatchObject({ runId: "r1", status: "running" });
    status = { ...IDLE, last_run: { ...ended("failed").last_run, recovery_code: "strange_code", recovery_action: "strange_action" } };
    await open();
    expect(failure()?.textContent).toContain("Scout couldn't finish this answer. Nothing else was sent.");
    expect(document.body.textContent).not.toContain("strange");
    await advance(120_000);
    expect(sent).not.toHaveBeenCalled();
    const again = screen.getByRole("button", { name: "Ask again" });
    await act(async () => fireEvent.click(again));
    await act(async () => fireEvent.click(again));
    expect(sent.mock.calls).toEqual([["new question"]]);
    expect(failure()).toBeNull();
  });

  it("shows a stopped one after a reload, keeping the part of the reply that was stored", async () => {
    await open();
    status = ended("cancelled");
    rows = [...rows, turn(3, "assistant", "half an answer")];
    await open();
    expect(stopped()).not.toBeNull();
    expect(screen.getByText("half an answer")).toBeTruthy();
    expect(failure()).toBeNull();
  });

  it("shows only the reply of a completed one", async () => {
    await open();
    status = ended("completed");
    rows = [...rows, turn(3, "assistant", "the answer")];
    await open();
    expect(screen.getByText("the answer")).toBeTruthy();
    expect(chat.run).toBeNull();
  });

  it("says it in Vietnamese too", async () => {
    await open();
    status = ended("failed");
    await open({ locale: "vi" });
    expect(failure()?.textContent).toContain("Scout chưa hoàn thành câu trả lời.");
  });

  it("shows it when the run is followed to its end after a reload", async () => {
    await open();
    status = ended("failed");
    await advance(RUN_RECHECK_FIRST_MS);
    expect(failure()).not.toBeNull();
  });

  it("shows it after a reconnect", async () => {
    status = IDLE;
    const { connection } = await open();
    await act(async () => chat.send("hello"));
    connection("offline");
    status = ended("failed");
    connection("connected");
    await advance(0);
    expect(failure()).not.toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ask again" })));
    expect(sent.mock.calls).toEqual([["hello"], ["hello"]]);
  });

  it("shows it when the identity is verified only after the first answer", async () => {
    await open();
    status = ended("failed");
    const { verify } = await open({ verified: false });
    expect(chat.run).toBeNull();
    verify();
    await advance(0);
    expect(failure()).not.toBeNull();
  });

  it("waits for history before it says anything", async () => {
    await open();
    status = ended("failed");
    let release: (v: unknown) => void = () => {};
    await open({ handlers: { "chat.history": () => new Promise((resolve) => (release = resolve)) } });
    expect(failure()).toBeNull();
    await act(async () => release(mapHistory({ messages: rows })));
    await act(async () => release(mapHistory({ messages: rows })));
    await advance(0);
    expect(failure()).not.toBeNull();
  });
});

describe("an outcome that is not told", () => {
  it.each([
    ["another run's outcome", ended("failed", "r9")],
    ["no outcome", IDLE],
    ["an outcome it does not know", ended("expired")],
    ["a run id that is no text", { ...IDLE, last_run: { run_id: 1, outcome: "failed" } }],
  ])("claims nothing for %s, and history is read", async (_name, answer) => {
    await open();
    status = answer;
    rows = [...rows, turn(3, "assistant", "the answer")];
    await advance(RUN_RECHECK_FIRST_MS);
    expect(chat.run).toBeNull();
    expect(screen.getByText("the answer")).toBeTruthy();
    await open();
    expect(chat.run).toBeNull();
  });

  it("claims nothing when this page never learnt a run id", async () => {
    status = ended("failed");
    await open();
    expect(chat.run).toBeNull();
    cleanup();
    status = { running: true };
    await open();
    expect(chat.run).toMatchObject({ status: "running" });
    status = ended("failed");
    await advance(RUN_RECHECK_FIRST_MS);
    expect(chat.run).toBeNull();
  });

  it("remembers no run without a verified identity, nor after its account signs out", async () => {
    await open({ verified: false });
    expect(chat.run).toMatchObject({ runId: "r1" });
    expect(sessionStorage).toHaveLength(0);
    await open();
    expect(sessionStorage).toHaveLength(1);
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/question|answer/);
    cleanup();
    await announceSignOut(TEST_ACCOUNT);
    expect(sessionStorage).toHaveLength(0);
  });

  it.each(["{", "7", '[1,["k"],["k",{"runId":2}]]'])("opens as usual when the tab's storage holds %s", async (junk) => {
    sessionStorage.setItem("dewee:followed-runs", junk);
    status = ended("failed");
    await open();
    expect(chat.run).toBeNull();
    expect(chat.messages).toHaveLength(3);
  });
});

describe("an outcome beside what is already here", () => {
  it("adds no failure under a reply history holds", async () => {
    await open();
    status = ended("failed");
    rows = [...rows, turn(3, "assistant", "the answer")];
    await open();
    expect(screen.getByText("the answer")).toBeTruthy();
    expect(chat.run).toBeNull();
  });

  it("still shows the failure when the agent only spoke before using a tool", async () => {
    await open();
    status = ended("failed");
    rows = [...rows, turn(3, "assistant", "let me look"), turn(4, "tool", "[redacted]")];
    await open();
    expect(screen.getByText("let me look")).toBeTruthy();
    expect(failure()).not.toBeNull();
  });

  it("offers no Ask again when the failed question was not stored, rather than ask the one before it", async () => {
    rows = rows.slice(0, 2);
    await open();
    status = ended("failed");
    await open();
    expect(failure()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
    act(() => chat.retryRun());
    await advance(0);
    expect(sent).not.toHaveBeenCalled();
  });

  it("does not bring back an outcome that was seen here or put away", async () => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "run.failed", runId: "r1", payload: { message: "No." } }));
    status = ended("failed");
    await open();
    expect(chat.run).toBeNull();

    followRun(OWNER, { runId: "r1", after: null });
    await open();
    expect(failure()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await open();
    expect(chat.run).toBeNull();
  });

  it.each(["before", "while"])("leaves a run begun %s history is read alone", async (when) => {
    await open();
    newer = "n";
    let release: ((v: unknown) => void) | undefined;
    const slow = () => new Promise((resolve) => (release = resolve));
    status = ended("failed");
    let reads = 0;
    await open({ handlers: { "chat.history": () => (reads++ ? slow() : mapHistory({ messages: rows })) } });
    expect(failure()).toBeNull();
    await act(async () => chat.send("newer"));
    if (when === "before") act(() => emit({ type: "run.completed", runId: "n1", payload: { content: "newer answer" } }));
    await act(async () => release?.(mapHistory({ messages: rows })));
    await advance(0);
    expect(failure()).toBeNull();
    if (when === "while") expect(chat.run).toMatchObject({ status: "running" });
  });

  it.each([
    ["on its way", () => new Promise(() => {})],
    ["sent, its run not begun", () => ({})],
  ])("shows no older outcome under a newer message %s", async (_, send) => {
    await open();
    let release: ((v: unknown) => void) | undefined;
    const slow = () => new Promise((resolve) => (release = resolve));
    status = ended("failed");
    let reads = 0;
    await open({ handlers: { "chat.history": () => (reads++ ? slow() : mapHistory({ messages: rows })), "chat.send": send } });
    await act(async () => chat.send("newer"));
    for (let i = 0; i < 2; i++) await act(async () => release?.(mapHistory({ messages: rows })));
    await advance(0);
    expect(failure()).toBeNull();
  });

  it("shows no older outcome under a message already on its way when the server tells it", async () => {
    await open();
    let answer: ((v: unknown) => void) | undefined;
    const handlers = {
      "chat.session.status": () => new Promise((resolve) => (answer = resolve)),
      "chat.send": () => new Promise(() => {}),
    };
    await open({ handlers });
    await act(async () => chat.send("newer"));
    await act(async () => answer?.(ended("failed")));
    await advance(0);
    expect(failure()).toBeNull();
  });

  it("follows the newer run the server reports instead of the one remembered", async () => {
    await open();
    status = { running: true, run_id: "r2" };
    await open();
    expect(chat.run).toMatchObject({ runId: "r2", status: "running" });
    status = ended("failed", "r1");
    await advance(RUN_RECHECK_FIRST_MS);
    expect(chat.run).toBeNull();
  });
});

describe("an answer whose stream was cut", () => {
  const cut = { type: "run.failed", runId: "r1", payload: { message: "The answer was interrupted.", interrupted: true } };
  const begin = async () => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "chunk", runId: "r1", payload: { content: "half" } }));
  };

  it("goes on as still answering while the server runs it, then shows its reply", async () => {
    await begin();
    status = RUNNING;
    await act(async () => emit(cut));
    await advance(0);
    expect(chat.run).toMatchObject({ runId: "r1", status: "running", resumed: true });
    status = ended("completed");
    rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "half and the rest")];
    await advance(RUN_RECHECK_FIRST_MS);
    expect(chat.run).toBeNull();
    expect(screen.getByText("half and the rest")).toBeTruthy();
  });

  it.each([
    ["completed", null],
    ["cancelled", "cancelled"],
    ["failed", "failed"],
  ])("takes the server's word that it %s", async (outcome, shown) => {
    await begin();
    status = ended(outcome);
    if (outcome === "completed") rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "whole")];
    await act(async () => emit(cut));
    await advance(0);
    expect(chat.run?.status ?? null).toBe(shown);
    expect(document.body.textContent).not.toContain("The answer was interrupted.");
  });

  it("stays as cut when the server cannot tell, asking again only while it does not answer", async () => {
    await begin();
    status = { status: "queued" };
    const before = asked.mock.calls.length;
    await act(async () => emit(cut));
    await advance(0);
    expect(failure()).not.toBeNull();
    status = IDLE;
    await advance(RUN_RECHECK_FIRST_MS);
    expect(asked.mock.calls.length - before).toBe(2);
    await advance(120_000);
    expect(asked.mock.calls.length - before).toBe(2);
    expect(failure()).not.toBeNull();
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("does not come back once put away, whatever the server tells later", async () => {
    await begin();
    status = { status: "queued" };
    await act(async () => emit(cut));
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    status = ended("failed");
    await open();
    expect(chat.run).toBeNull();
  });

  it("is told after a reload too", async () => {
    await begin();
    rows = [...rows, turn(3, "user", "hello")];
    status = new Error("unreachable");
    await act(async () => emit(cut));
    status = ended("failed");
    await open();
    expect(failure()).not.toBeNull();
  });
});
