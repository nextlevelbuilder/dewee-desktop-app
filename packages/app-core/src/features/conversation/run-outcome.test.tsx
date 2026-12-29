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
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { type AppStatusEvent, withAppStatus } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { askedSince, followedRun, followRun, noteFirstRun, rowBeforeRun } from "./followed-run";
import { MessageList } from "./message-list";
import { parseHistoryPage } from "./parse";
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
/** A tool's result that made a file, and an agent's words that called a tool. */
const made = (n: number) => ({
  ...turn(n, "tool", "[redacted]"),
  media_refs: [{ kind: "image", mime_type: "image/png", path: "/v1/files/ws/shot.png" }],
});
const calling = (n: number) => ({ ...turn(n, "assistant", "let me look"), tool_calls: [{ id: "t1", name: "search" }] });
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

/** Shows another conversation in the same page. */
let visit: (sessionKey: string) => void;

function Screen() {
  const [sessionKey, setSessionKey] = useState(target.sessionKey);
  visit = setSessionKey;
  chat = useChatSession({ ...target, sessionKey });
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
async function open({
  verified = true,
  handlers = {} as Record<string, FixtureHandler>,
  locale = "en" as "en" | "vi",
  wrap = (t: Transport): Transport => t,
} = {}) {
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
        transport: wrap({ ...base, state: () => state, onState: (l) => states.on(l) }),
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
    /** The adapter names the same person's account by another id. */
    rename: () => act(() => fake.setSession({ status: "signed-in", account: { ...TEST_ACCOUNT, id: "renamed" } })),
    /** The session ends, in the way it also does before a deliberate sign-out is announced. */
    leave: () => act(() => fake.setSession({ status: "signed-out" })),
    verify: () => act(() => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT })),
    connection(next: ConnectionState) {
      act(() => {
        state = next;
        states.emit(next);
      });
    },
  };
}

const down = () => {
  throw new Error("down");
};
const history = () => mapHistory({ messages: rows });
const cut = (runId: string) => ({ type: "run.failed", runId, payload: { message: "The answer was interrupted.", interrupted: true } });
const again = () => screen.queryByRole("button", { name: "Ask again" });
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

  it.each([
    ["spoke before using a tool", [turn(3, "assistant", "let me look"), turn(4, "tool", "[redacted]")]],
    ["spoke before a tool that made a file", [turn(3, "assistant", "let me look"), made(4)]],
    ["called a tool whose result was not stored", [calling(3)]],
  ])("still shows the failure when the agent only %s", async (_what, stored) => {
    await open();
    status = ended("failed");
    rows = [...rows, ...stored];
    await open();
    expect(screen.getByText("let me look")).toBeTruthy();
    expect(failure()).not.toBeNull();
    expect(again()).not.toBeNull();
  });

  it("offers no Ask again for a question that has its reply, although the agent went on using tools", async () => {
    await open();
    status = ended("failed");
    rows = [...rows, turn(3, "assistant", "the answer"), calling(4), made(5)];
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers no Ask again when the failed question was not stored, rather than ask the one before it", async () => {
    rows = rows.slice(0, 2);
    await open();
    status = ended("failed");
    await open();
    expect(failure()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
    act(() => chat.retryRun?.());
    await advance(0);
    expect(sent).not.toHaveBeenCalled();
  });

  it("says a spend cap stopped the answer, without offering to ask again", async () => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "run.failed", runId: "r1", payload: { message: "server words", code: "usage_cap_exceeded" } }));
    expect(failure()?.textContent).toContain("A spend cap is reached, so Scout couldn't finish this answer.");
    expect(failure()?.textContent).toContain("People can keep chatting.");
    expect(document.body.textContent).not.toContain("server words");
    expect(again()).toBeNull();
  });

  it("does not bring back an outcome that was seen here or put away", async () => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "run.failed", runId: "r1", payload: { message: "No." } }));
    status = ended("failed");
    await open();
    expect(chat.run).toBeNull();

    followRun(OWNER, { runId: "r1" });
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
  const begin = async () => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "chunk", runId: "r1", payload: { content: "half" } }));
  };

  it("goes on as still answering while the server runs it, then shows its reply", async () => {
    await begin();
    status = RUNNING;
    await act(async () => emit(cut("r1")));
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
    await act(async () => emit(cut("r1")));
    await advance(0);
    expect(chat.run?.status ?? null).toBe(shown);
    expect(document.body.textContent).not.toContain("The answer was interrupted.");
  });

  it("stays as cut when the server cannot tell, asking again only while it does not answer", async () => {
    await begin();
    status = { status: "queued" };
    const before = asked.mock.calls.length;
    await act(async () => emit(cut("r1")));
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

  describe("and the server does not say how it ended", () => {
    const cutOff = async (stored: Record<string, unknown>[]) => {
      await begin();
      rows = [...rows, ...stored];
      await act(async () => emit(cut("r1")));
      await advance(0);
    };

    it("shows no failure once history holds the reply to its question", async () => {
      await cutOff([turn(3, "user", "hello"), turn(4, "assistant", "whole")]);
      expect(screen.getByText("whole")).toBeTruthy();
      expect(chat.run).toBeNull();
      expect(failure()).toBeNull();
    });

    it.each([
      ["no reply is stored", [turn(3, "user", "hello")]],
      ["its question is not stored", []],
      ["the question stored is another one", [turn(3, "user", "from my phone"), turn(4, "assistant", "whole")]],
      ["another question came after it", [turn(3, "user", "hello"), turn(4, "user", "from my phone"), turn(5, "assistant", "whole")]],
      [
        "the agent only spoke before using a tool",
        [turn(3, "user", "hello"), turn(4, "assistant", "let me look"), turn(5, "tool", "[redacted]")],
      ],
      ["a tool only made a file", [turn(3, "user", "hello"), turn(4, "assistant", "let me look"), made(5)]],
      ["the tool's result is not stored", [turn(3, "user", "hello"), calling(4)]],
    ])("keeps the failure when %s", async (_why, stored) => {
      await cutOff(stored);
      expect(failure()).not.toBeNull();
    });

    it("keeps the failure when history cannot be read after the cut", async () => {
      status = IDLE;
      let fail = false;
      await open({ handlers: { "chat.history": () => (fail ? down() : history()) } });
      await act(async () => chat.send("hello"));
      await advance(0);
      fail = true;
      await act(async () => emit(cut("r1")));
      await advance(60_000);
      expect(failure()).not.toBeNull();
    });

    it.each([
      ["the reply was stored late", "late"],
      ["the first read after the cut failed", "failed"],
    ])("takes the failure back on a later read when %s", async (_why, how) => {
      status = IDLE;
      let fail = false;
      const { connection } = await open({ handlers: { "chat.history": () => (fail ? down() : history()) } });
      await act(async () => chat.send("hello"));
      await advance(0);
      const stored = [turn(3, "user", "hello"), turn(4, "assistant", "whole")];
      if (how === "failed") {
        rows = [...rows, ...stored];
        fail = true;
      }
      await act(async () => emit(cut("r1")));
      // Past every retry of that read.
      await advance(60_000);
      expect(failure()).not.toBeNull();
      if (how === "late") rows = [...rows, ...stored];
      fail = false;
      connection("offline");
      connection("connected");
      await advance(0);
      expect(screen.getByText("whole")).toBeTruthy();
      expect(failure()).toBeNull();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it("keeps the failure when a later read holds the reply to another question", async () => {
      status = IDLE;
      const { connection } = await open();
      await act(async () => chat.send("hello"));
      await act(async () => emit(cut("r1")));
      await advance(0);
      rows = [...rows, turn(3, "user", "from my phone"), turn(4, "assistant", "whole")];
      connection("offline");
      connection("connected");
      await advance(0);
      expect(screen.getByText("whole")).toBeTruthy();
      expect(failure()).not.toBeNull();
    });

    it("shows no failure when the stream was cut before the question's place was read", async () => {
      status = IDLE;
      let slow = false;
      const waiting: (() => void)[] = [];
      await open({
        handlers: {
          "chat.history": () => {
            const now = history();
            if (!slow) return now;
            slow = false;
            return new Promise((resolve) => waiting.push(() => resolve(now)));
          },
        },
      });
      // The read made as the run is first seen is still out when the stream is cut.
      slow = true;
      await act(async () => chat.send("hello"));
      rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "whole")];
      await act(async () => emit(cut("r1")));
      await advance(0);
      await act(async () => {
        for (const release of waiting) release();
      });
      await advance(0);
      expect(screen.getByText("whole")).toBeTruthy();
      expect(failure()).toBeNull();
    });

    it("keeps the failure when the server names another run", async () => {
      await begin();
      status = ended("completed", "r9");
      rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "whole")];
      await act(async () => emit(cut("r1")));
      await advance(0);
      expect(failure()).not.toBeNull();
    });
  });

  it("keeps a failure told by its own event while history was read for a run the server no longer names", async () => {
    status = IDLE;
    let slow = false;
    const waiting: (() => void)[] = [];
    const { connection } = await open({
      handlers: { "chat.history": () => (slow ? new Promise((resolve) => waiting.push(() => resolve(history()))) : history()) },
    });
    await act(async () => chat.send("hello"));
    await advance(0);
    connection("offline");
    slow = true;
    connection("connected");
    await advance(0);
    await act(async () => emit({ type: "run.failed", runId: "r1", payload: { message: "x" } }));
    expect(failure()).not.toBeNull();
    rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "whole")];
    slow = false;
    await act(async () => {
      for (const release of waiting) release();
    });
    await advance(0);
    expect(screen.getByText("whole")).toBeTruthy();
    expect(failure()).not.toBeNull();
  });

  it("does not come back once put away, whatever the server tells later", async () => {
    await begin();
    status = { status: "queued" };
    await act(async () => emit(cut("r1")));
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
    await act(async () => emit(cut("r1")));
    status = ended("failed");
    await open();
    expect(failure()).not.toBeNull();
  });
});

it("clears a run whose events name none, although the conversation's first run is told to have failed", async () => {
  noteFirstRun("first", null);
  status = IDLE;
  const { connection } = await open({
    handlers: {
      "chat.send": (_params, out) => {
        emit = (event) => out("agent", { sessionKey: target.sessionKey, ...event });
        return {};
      },
    },
  });
  await act(async () => chat.send("hello"));
  act(() => emit({ type: "run.started" }));
  connection("offline");
  status = ended("failed", "first");
  connection("connected");
  await advance(0);
  expect(chat.run).toBeNull();
});

describe("an outcome while history cannot be read", () => {
  it.each(["the page is closed", "another conversation is opened"])(
    "is told on coming back when %s before history arrived",
    async (how) => {
      await open();
      status = ended("failed");
      let slow = true;
      const waiting: (() => void)[] = [];
      const held = () => (slow ? new Promise((resolve) => waiting.push(() => resolve(history()))) : history());
      await open({ handlers: { "chat.history": held } });
      expect(failure()).toBeNull();
      if (how === "the page is closed") cleanup();
      else act(() => visit("agent:a1:app:direct:u_1-2"));
      slow = false;
      await act(async () => {
        for (const release of waiting) release();
      });
      await advance(0);
      expect(followedRun(OWNER)).toMatchObject({ runId: "r1" });
      if (how === "the page is closed") await open();
      else act(() => visit(target.sessionKey));
      await advance(0);
      expect(failure()).not.toBeNull();
      expect(again()).not.toBeNull();
    },
  );

  it.each([
    ["at all", 0],
    ["again after the first read", 1],
  ])("is not told when history cannot be read %s, and is once it can", async (_, readable) => {
    await open();
    status = ended("failed");
    let reads = 0;
    let works = false;
    await open({ handlers: { "chat.history": () => (works || reads++ < readable ? history() : down()) } });
    await advance(20_000);
    expect(failure()).toBeNull();
    expect(asked.mock.calls.length).toBeLessThan(8);
    works = true;
    await advance(60_000);
    expect(failure()).not.toBeNull();
    const before = asked.mock.calls.length;
    await advance(120_000);
    expect(asked.mock.calls.length).toBe(before);
  });

  it("keeps a run on screen as still answering, then shows its reply", async () => {
    status = IDLE;
    let works = true;
    const { connection } = await open({ handlers: { "chat.history": () => (works ? history() : down()) } });
    await act(async () => chat.send("hello"));
    connection("offline");
    works = false;
    status = ended("failed");
    connection("connected");
    await advance(20_000);
    expect(chat.run).toMatchObject({ runId: "r1", status: "running" });
    rows = [...rows, turn(3, "user", "hello"), turn(4, "assistant", "whole")];
    works = true;
    await advance(60_000);
    expect(chat.run).toBeNull();
    expect(screen.getByText("whole")).toBeTruthy();
  });

  it("does not hold a waiting message for good", async () => {
    let works = true;
    const { connection } = await open({ handlers: { "chat.history": () => (works ? history() : down()) } });
    connection("offline");
    await act(async () => chat.send("later"));
    works = false;
    status = ended("failed");
    connection("connected");
    await advance(20_000);
    expect(sent).not.toHaveBeenCalled();
    await advance(60_000);
    expect(sent.mock.calls).toEqual([["later"]]);
  });
});

describe("a later turn of the same page", () => {
  /** One turn answered here and stored, then a second one begun. */
  const secondTurn = async (first: "answered" | "stopped" | "failed" = "answered") => {
    rows = rows.slice(0, 2);
    status = IDLE;
    await open();
    await act(async () => chat.send("q1"));
    rows = [...rows, turn(3, "user", "q1")];
    if (first !== "failed") rows = [...rows, turn(4, "assistant", "a1")];
    act(() => emit({ type: "chunk", runId: "r1", payload: { content: "a1" } }));
    act(() => emit({ type: { answered: "run.completed", stopped: "run.cancelled", failed: "run.failed" }[first], runId: "r1" }));
    await act(async () => chat.send("q2"));
    await advance(0);
    status = ended("failed", "r2");
  };

  it("keeps the replies streamed here on screen until the screen's own history has them", async () => {
    await secondTurn("stopped");
    expect(chat.messages.some((m) => m.interrupted === "stopped")).toBe(true);
  });

  it.each(["answered", "stopped", "failed"] as const)(
    "still shows its failure after one that was %s, its question not stored",
    async (first) => {
      await secondTurn(first);
      await act(async () => emit(cut("r2")));
      await advance(0);
      expect(failure()).not.toBeNull();
      fireEvent.click(again() as HTMLElement);
      await advance(0);
      expect(sent.mock.calls.at(-1)).toEqual(["q2"]);
    },
  );

  it.each(["answered", "stopped", "failed"] as const)("tells its failure after a reload and one that was %s", async (first) => {
    await secondTurn(first);
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it.each(["answered", "stopped", "failed"] as const)("asks its own question again after a reload and one that was %s", async (first) => {
    await secondTurn(first);
    rows = [...rows, turn(5, "user", "q2")];
    await open();
    fireEvent.click(again() as HTMLElement);
    await advance(0);
    expect(sent.mock.calls.at(-1)).toEqual(["q2"]);
  });

  it("asks its own question again when history held it before its place was read", async () => {
    rows = rows.slice(0, 2);
    status = IDLE;
    await open();
    await act(async () => chat.send("q1"));
    act(() => emit({ type: "run.completed", runId: "r1", payload: { content: "a1" } }));
    rows = [...rows, turn(3, "user", "q1"), turn(4, "assistant", "a1"), turn(5, "user", "q2")];
    await act(async () => chat.send("q2"));
    await advance(0);
    status = ended("failed", "r2");
    await open();
    fireEvent.click(again() as HTMLElement);
    await advance(0);
    expect(sent.mock.calls.at(-1)).toEqual(["q2"]);
  });

  it("offers no earlier question when it is not known where its turn began", async () => {
    await secondTurn();
    rows = [...rows, turn(5, "assistant", "Let me check."), turn(6, "tool", "[redacted]")];
    followRun(OWNER, { runId: "r2" });
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers no Ask again for a turn history does not show, although the agent spoke in it", async () => {
    await secondTurn();
    rows = [...rows, turn(6, "assistant", "Let me check."), turn(7, "tool", "[redacted]")];
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("does not take back a failure seen here when where its turn began could not be read", async () => {
    rows = rows.slice(0, 2);
    status = IDLE;
    let works = true;
    await open({ handlers: { "chat.history": () => (works ? history() : down()) } });
    await act(async () => chat.send("q1"));
    rows = [...rows, turn(3, "user", "q1"), turn(4, "assistant", "a1")];
    act(() => emit({ type: "run.completed", runId: "r1", payload: { content: "a1" } }));
    works = false;
    await act(async () => chat.send("q2"));
    await advance(0);
    works = true;
    status = ended("failed", "r2");
    await act(async () => emit(cut("r2")));
    await advance(0);
    expect(failure()).not.toBeNull();
  });
});

describe("a run that took a setup card's answer", () => {
  const cardTurn = (n: number) => turn(n, "user", "[[dewee:ui-action-result v1]] choice_request c1: {}");
  /** Asked, and answered with a card only: the turn ends in a tool call. */
  const asked = () => [turn(1, "user", "Q"), turn(2, "assistant", "Pick one."), turn(3, "tool", "[redacted]")];

  it.each(["it was in flight when the page opened", "a reload"])("never offers the older question again after %s", async (how) => {
    rows = [...asked(), cardTurn(4)];
    await open();
    status = ended("failed");
    if (how === "a reload") await open();
    else await advance(RUN_RECHECK_FIRST_MS);
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
    expect(chat.run?.ask).toBeNull();
    expect(chat.messages.map((m) => m.text)).toEqual(["Q", "Pick one."]);
  });

  it("does not hide the question asked after it", async () => {
    rows = [...asked(), cardTurn(4), turn(5, "assistant", "Noted."), turn(6, "user", "next")];
    await open();
    status = ended("failed");
    await open();
    expect(failure()).not.toBeNull();
    fireEvent.click(again() as HTMLElement);
    await advance(0);
    expect(sent.mock.calls.at(-1)).toEqual(["next"]);
  });

  it("begins at that answer when it was handed over here, also below a question typed here", () => {
    const read = (messages: unknown[]) => parseHistoryPage(mapHistory({ messages })).messages;
    const stored = read([...asked(), cardTurn(4)]);
    const later = read([...asked(), cardTurn(4), turn(5, "user", "next")]);
    for (const [question, handedOver] of [
      [undefined, true],
      [{ id: "m1", words: "Q", before: 0 }, false],
    ] as const) {
      const after = rowBeforeRun(stored, { question, resumed: false }, handedOver);
      expect(askedSince(stored, { runId: "r1", after })).toBe(false);
      expect(askedSince(later, { runId: "r1", after })).toBe(true);
    }
  });

  it("says nothing of its failure once a newer question was asked elsewhere", async () => {
    rows = [...asked(), cardTurn(4)];
    await open();
    rows = [...rows, turn(5, "user", "next")];
    status = ended("failed");
    await open();
    expect(failure()).toBeNull();
  });
});

describe("a turn after rows this page never read", () => {
  /** Another device asked and was answered; this page then sends its own, first message. */
  const behindOthers = async () => {
    rows = rows.slice(0, 2);
    status = IDLE;
    await open();
    rows = [...rows, turn(3, "user", "from my phone"), turn(4, "assistant", "phone reply")];
    await act(async () => chat.send("mine"));
    await advance(0);
    status = ended("failed");
  };

  it.each(["its stream was cut", "a reload"])("still shows its failure after %s", async (what) => {
    await behindOthers();
    rows = [...rows, turn(5, "user", "mine")];
    if (what === "a reload") await open();
    else await act(async () => emit(cut("r1")));
    await advance(0);
    expect(failure()).not.toBeNull();
    fireEvent.click(again() as HTMLElement);
    await advance(0);
    expect(sent.mock.calls.at(-1)).toEqual(["mine"]);
  });

  it("offers no Ask again for the answered question when its own was not stored", async () => {
    await behindOthers();
    rows = [...rows, turn(6, "assistant", "Let me check."), turn(7, "tool", "[redacted]")];
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });
});

describe("the place of a turn read late", () => {
  /** Sends a message whose place is not read yet; the returned call answers what waits by now. */
  const waitingForPlace = async () => {
    rows = rows.slice(0, 2);
    status = IDLE;
    let slow = false;
    const waiting: (() => void)[] = [];
    const held = () => {
      const page = history();
      return slow ? new Promise((resolve) => waiting.push(() => resolve(page))) : page;
    };
    const page = await open({ handlers: { "chat.history": held } });
    slow = true;
    await act(async () => chat.send("q1"));
    await advance(0);
    expect(waiting).toHaveLength(1);
    expect(followedRun(OWNER)).toEqual({ runId: "r1", by: "message" });
    const answer = async () => {
      await act(async () => {
        for (const resolve of waiting) resolve();
      });
      await advance(0);
    };
    return { ...page, answer };
  };

  it.each(["RATE_LIMITED", "UNAVAILABLE"] as const)("is read once and raises no app-wide banner when refused with %s", async (code) => {
    status = IDLE;
    const events: AppStatusEvent[] = [];
    let refused = false;
    let reads = 0;
    await open({
      handlers: {
        "chat.history": () => {
          if (!refused) return history();
          reads++;
          throw new RpcError({ code, message: "refused", retryable: true });
        },
      },
      wrap: (t) => withAppStatus(t, { dispatch: (e) => events.push(e), getStatus: () => ({ unsupported: null }) }),
    });
    refused = true;
    events.length = 0;
    await act(async () => chat.send("hello"));
    await advance(30_000);
    expect(reads).toBe(1);
    expect(events.filter((e) => e.type !== "request-ok")).toEqual([]);
    expect(followedRun(OWNER)).toEqual({ runId: "r1", by: "message" });
  });

  it("does not replace a newer run once its page was closed", async () => {
    const { answer } = await waitingForPlace();
    status = { running: true, run_id: "r9" };
    await open();
    const now = followedRun(OWNER);
    expect(now).toMatchObject({ runId: "r9" });
    await answer();
    expect(followedRun(OWNER)).toEqual(now);
  });

  it("does not bring back a failure put away since its page was closed", async () => {
    const { answer } = await waitingForPlace();
    status = ended("failed");
    rows = [...rows, turn(3, "user", "q1")];
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await answer();
    await open();
    expect(failure()).toBeNull();
  });

  it.each(["a newer question was sent", "its failure was put away"])(
    "is not remembered over what is there once its stream was cut and %s",
    async (what) => {
      status = IDLE;
      let slow = false;
      const waiting: (() => void)[] = [];
      await open({
        handlers: {
          "chat.history": () => {
            const now = history();
            if (!slow) return now;
            slow = false;
            return new Promise((resolve) => waiting.push(() => resolve(now)));
          },
        },
      });
      slow = true;
      await act(async () => chat.send("q1"));
      await advance(0);
      await act(async () => emit(cut("r1")));
      await advance(0);
      if (what === "a newer question was sent") await act(async () => chat.send("q2"));
      else fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await advance(0);
      const now = followedRun(OWNER);
      expect(now?.runId).toBe(what === "a newer question was sent" ? "r2" : undefined);
      expect(waiting).toHaveLength(1);
      await act(async () => waiting[0]?.());
      await advance(0);
      expect(followedRun(OWNER)).toEqual(now);
    },
  );

  it.each(["more of the answer", "another key of its account"])("is still learnt when %s arrives meanwhile", async (what) => {
    const { answer, rename } = await waitingForPlace();
    if (what === "more of the answer") act(() => emit({ type: "chunk", runId: "r1", payload: { content: "half" } }));
    else rename();
    await advance(0);
    await answer();
    const [[, run]] = JSON.parse(sessionStorage.getItem("dewee:followed-runs") ?? "[]");
    expect(run).toMatchObject({ runId: "r1", after: expect.any(String) });
  });
});

it("waits for the read that took the place of its own", async () => {
  await open();
  status = ended("failed");
  let reads = 0;
  const waiting: ((v: unknown) => void)[] = [];
  await open({ handlers: { "chat.history": () => (reads++ ? new Promise((resolve) => waiting.push(resolve)) : history()) } });
  await act(async () => void chat.reloadHistory());
  await advance(0);
  expect(waiting).toHaveLength(2);
  expect(failure()).toBeNull();
  await act(async () => waiting[1]?.(history()));
  await advance(0);
  expect(failure()).not.toBeNull();
});

describe("a question asked elsewhere meanwhile", () => {
  it("is not offered as the failed one, and no failure is told below it", async () => {
    await open();
    status = ended("failed");
    let reads = 0;
    await open({
      handlers: { "chat.history": () => mapHistory({ messages: reads++ ? [...rows, turn(3, "user", "from my phone")] : rows }) },
    });
    expect(screen.getByText("from my phone")).toBeTruthy();
    expect(chat.run).toBeNull();
  });

  it("leaves no stopped note below its reply", async () => {
    await open();
    status = ended("cancelled");
    rows = [...rows, turn(3, "user", "from my phone"), turn(4, "assistant", "newer reply")];
    await open();
    expect(screen.getByText("newer reply")).toBeTruthy();
    expect(stopped()).toBeNull();
  });
});

describe("what is remembered of a run", () => {
  it("moves with the conversation when its account is known by another id", async () => {
    const { rename } = await open();
    const before = followedRun(OWNER);
    expect(before).toMatchObject({ runId: "r1" });
    rename();
    await advance(0);
    expect(followedRun(OWNER)).toBeUndefined();
    expect(followedRun(verifiedKey({ ...TEST_ACCOUNT, id: "renamed" }, JSON.stringify([target.agentId, target.sessionKey])))).toEqual(
      before,
    );
  });

  it("moves along while its outcome waits for history", async () => {
    let works = true;
    await open();
    works = false;
    status = ended("failed");
    const { rename } = await open({ handlers: { "chat.history": () => (works ? history() : down()) } });
    rename();
    await advance(0);
    expect(failure()).toBeNull();
    works = true;
    await advance(60_000);
    expect(failure()).not.toBeNull();
  });

  it("is gone for good once its account signed out on purpose, though the page stays", async () => {
    const { leave, verify } = await open();
    expect(sessionStorage).toHaveLength(1);
    status = ended("failed");
    leave();
    await act(async () => announceSignOut(TEST_ACCOUNT));
    expect(sessionStorage).toHaveLength(0);
    verify();
    await advance(40_000);
    expect(chat.run).toBeNull();
    expect(sessionStorage).toHaveLength(0);
  });

  it.each(["history", "the place of its turn"])("is not written back when %s arrives after such a sign-out", async (what) => {
    const waiting: ((v: unknown) => void)[] = [];
    let slow = what === "history";
    status = slow ? RUNNING : IDLE;
    const slowly = () => (slow ? new Promise((resolve) => waiting.push(resolve)) : history());
    await open({ handlers: { "chat.history": slowly } });
    if (!slow) {
      await act(async () => chat.send("q1"));
      act(() => emit({ type: "run.completed", runId: "r1", payload: { content: "a1" } }));
      slow = true;
      await act(async () => chat.send("q2"));
    }
    expect(waiting.length).toBeGreaterThan(0);
    expect(sessionStorage).toHaveLength(1);
    status = null;
    const signedOut = announceSignOut(TEST_ACCOUNT);
    await act(async () => {
      for (const resolve of waiting) resolve(history());
      await signedOut;
    });
    await advance(0);
    expect(sessionStorage).toHaveLength(0);
  });

  it("is not kept again when its turn ended before the place of that turn was read", async () => {
    status = IDLE;
    let slow = false;
    const waiting: ((v: unknown) => void)[] = [];
    await open({ handlers: { "chat.history": () => (slow ? new Promise((resolve) => waiting.push(resolve)) : history()) } });
    await act(async () => chat.send("q1"));
    act(() => emit({ type: "run.completed", runId: "r1", payload: { content: "a1" } }));
    slow = true;
    await act(async () => chat.send("q2"));
    act(() => emit({ type: "run.completed", runId: "r2", payload: { content: "a2" } }));
    expect(waiting).toHaveLength(1);
    await act(async () => waiting[0]?.(history()));
    expect(followedRun(OWNER)).toBeUndefined();
  });

  it("is forgotten once its outcome was told", async () => {
    await open();
    status = ended("failed");
    await advance(RUN_RECHECK_FIRST_MS);
    expect(failure()).not.toBeNull();
    expect(followedRun(OWNER)).toBeUndefined();
    await open();
    expect(chat.run).toBeNull();
  });

  it.each(["another run is followed", "another conversation is open"])("tells nothing once %s while history is read", async (what) => {
    await open();
    status = ended("failed");
    const waiting: ((v: unknown) => void)[] = [];
    let reads = 0;
    await open({ handlers: { "chat.history": () => (reads++ === 1 ? new Promise((resolve) => waiting.push(resolve)) : history()) } });
    expect(waiting).toHaveLength(1);
    if (what === "another run is followed") followRun(OWNER, { runId: "r8" });
    else act(() => visit("agent:a1:app:direct:u_1-2"));
    await act(async () => waiting[0]?.(history()));
    await advance(0);
    expect(chat.run).toBeNull();
    expect(followedRun(OWNER)).toMatchObject({ runId: what === "another run is followed" ? "r8" : "r1" });
  });
});

it("is not told in another conversation opened while history is read", async () => {
  const other = "agent:a1:app:direct:u_1-2";
  let slow = false;
  await open({ handlers: { "chat.history": () => (slow ? new Promise(() => {}) : history()) } });
  act(() => visit(other));
  await advance(0);
  status = RUNNING;
  act(() => visit(target.sessionKey));
  await advance(0);
  expect(chat.run).toMatchObject({ runId: "r1", status: "running" });
  slow = true;
  status = ended("failed");
  await advance(5000);
  act(() => visit(other));
  await advance(0);
  expect(chat.messages.length).toBeGreaterThan(0);
  expect(failure()).toBeNull();
  expect(followedRun(OWNER)).toMatchObject({ runId: "r1" });
});

describe("what a cut stream left of an answer", () => {
  it.each([
    ["is not called incomplete while the server still answers", "r1", false],
    ["stays called incomplete when the server answers another turn", "r7", true],
  ])("%s", async (_, running, incomplete) => {
    status = IDLE;
    await open();
    await act(async () => chat.send("hello"));
    act(() => emit({ type: "chunk", runId: "r1", payload: { content: "half" } }));
    status = { running: true, run_id: running };
    act(() => emit(cut("r1")));
    expect(chat.messages.some((m) => m.interrupted === "failed")).toBe(true);
    await advance(0);
    expect(chat.run).toMatchObject({ runId: running, status: "running" });
    expect(chat.messages.some((m) => m.interrupted === "failed")).toBe(incomplete);
  });
});

it("leaves an earlier answer that failed marked incomplete when a later cut one goes on", async () => {
  status = IDLE;
  await open();
  await act(async () => chat.send("q1"));
  act(() => emit({ type: "chunk", runId: "r1", payload: { content: "first half" } }));
  act(() => emit({ type: "run.failed", runId: "r1", payload: { message: "No." } }));
  await act(async () => chat.send("q2"));
  act(() => emit({ type: "chunk", runId: "r2", payload: { content: "second half" } }));
  status = { running: true, run_id: "r2" };
  act(() => emit(cut("r2")));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const marked = chat.messages.filter((m) => m.interrupted).map((m) => m.text);
  expect(chat.run).toMatchObject({ runId: "r2", status: "running" });
  expect(marked).toEqual(["first half"]);
});

it.each(["Ask again", "Dismiss"])("%s leaves focus on the conversation, not on the page", async (name) => {
  await open();
  status = ended("failed");
  await open();
  const button = screen.getByRole("button", { name });
  button.focus();
  await act(async () => fireEvent.click(button));
  expect(button.isConnected).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole("region", { name: "Conversation" }));
});

describe("a failed run and the message it answered", () => {
  /** Opens the page idle; every message waits for `answer(n, runId)`, the server's word on the nth one. */
  const waiting = async (handlers: Record<string, FixtureHandler> = {}) => {
    status = IDLE;
    rows = rows.slice(0, 2);
    const answers: ((v: unknown) => void)[] = [];
    let refuse = () => {};
    let out: (event: string, payload: unknown) => void = () => {};
    await open({
      handlers: {
        "chat.send": (params, send) => {
          sent((params as { message: string }).message);
          out = send;
          return new Promise((resolve, reject) => {
            answers.push(resolve);
            refuse = () => reject(new RpcError({ code: "INVALID_REQUEST", message: "x" }));
          });
        },
        ...handlers,
      },
    });
    return {
      refuse: () => act(async () => refuse()),
      say: (text: string) => act(async () => chat.send(text)),
      answer: (n: number, runId: string) => act(async () => answers[n]?.({ runId })),
      tell: (event: object) => act(async () => out("agent", { sessionKey: target.sessionKey, agentId: target.agentId, ...event })),
    };
  };
  const started = (runId: string) => ({ type: "run.started", runId });
  const failed = (runId: string) => ({ type: "run.failed", runId, payload: { message: "x" } });
  const pressed = async () => {
    sent.mockClear();
    const button = again();
    if (button) await act(async () => fireEvent.click(button));
    return sent.mock.calls.flat();
  };
  /** Leaves for another conversation and comes back while `runId` is in flight. */
  const comeBack = async (runId: string) => {
    act(() => visit("agent:a1:app:direct:u_1-2"));
    await advance(0);
    status = { running: true, run_id: runId };
    act(() => visit(target.sessionKey));
    await advance(0);
  };

  it.each([
    ["with no event before", false],
    ["seen to start", true],
  ])("is told from a message sent after it, %s", async (_how, start) => {
    const { say, answer, tell } = await waiting();
    await say("one");
    await say("two");
    await answer(0, "x1");
    await answer(1, "x2");
    if (start) await tell(started("x1"));
    await tell(failed("x1"));
    expect(await pressed()).toEqual(["one"]);
  });

  it("is still the first one's when it started before the server answered, and the second one keeps its own", async () => {
    const { say, answer, tell } = await waiting();
    await say("one");
    await say("two");
    await tell(started("x1"));
    await answer(0, "x1");
    await tell(failed("x1"));
    expect(again()).not.toBeNull();
    await tell(started("x2"));
    await tell(failed("x2"));
    expect(await pressed()).toEqual(["two"]);
  });

  it.each([
    ["with no event before", false],
    ["seen to start", true],
  ])("offers neither of two messages until the server names its run, %s", async (_how, start) => {
    const { say, answer, tell } = await waiting();
    await say("one");
    await say("two");
    if (start) await tell(started("x1"));
    await tell(failed("x1"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
    await answer(0, "x1");
    expect(await pressed()).toEqual(["one"]);
  });

  it.each([
    ["", false],
    [" and placed nowhere", true],
  ])("offers no later message for a run seen to start before that one was sent%s", async (_how, unplaced) => {
    let reads = 0;
    const { say, tell } = await waiting(unplaced ? { "chat.history": () => (reads++ ? down() : history()) } : {});
    await say("one");
    await tell(started("x1"));
    await say("two");
    await tell(failed("x1"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers nothing after coming back for a run seen while neither message was answered", async () => {
    const { say, tell } = await waiting();
    await say("one");
    await say("two");
    await tell(started("x1"));
    rows = [...rows, turn(3, "user", "two")];
    await comeBack("x1");
    await tell(failed("x1"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers the second message again once only that one is unanswered", async () => {
    const { say, answer, tell } = await waiting();
    await say("one");
    await say("two");
    await answer(0, "x1");
    await tell(failed("x2"));
    expect(await pressed()).toEqual(["two"]);
  });

  it.each(["failed after", "failed before"])("offers nothing for a run the server's answer tells apart, %s it", async (when) => {
    const { say, answer, tell } = await waiting();
    await say("mine");
    await tell(started("other"));
    if (when === "failed after") await answer(0, "x1");
    await tell(failed("other"));
    if (when === "failed before") {
      expect(again()).not.toBeNull();
      await answer(0, "x1");
    }
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it.each([
    ["its start, answered here", started("other"), true],
    ["a chunk, answered here", { type: "chunk", runId: "other", payload: { content: "a" } }, true],
    ["its start, answered while away", started("other"), false],
  ])("offers nothing for it after coming back either, seen by %s", async (_how, event, here) => {
    const { say, answer, tell } = await waiting();
    await say("mine");
    await tell(event);
    rows = [...rows, turn(3, "user", "mine")];
    if (here) await answer(0, "x1");
    await comeBack("other");
    if (!here) await answer(0, "x1");
    await tell(failed("other"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it.each([
    ["before the answers", true],
    ["after them", false],
  ])("offers no later message after coming back, its start seen %s", async (_how, early) => {
    const { say, answer, tell } = await waiting();
    await say("one");
    await say("two");
    if (early) await tell(started("x1"));
    await answer(0, "x1");
    if (!early) {
      await answer(1, "x2");
      await tell(started("x1"));
    }
    // The server keeps the second one only.
    rows = [...rows, turn(3, "user", "two")];
    await comeBack("x1");
    await tell(failed("x1"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers nothing after coming back for a run that began once the last message was answered", async () => {
    const { say, answer, tell } = await waiting();
    await say("mine");
    await answer(0, "x1");
    await tell(started("other"));
    rows = [...rows, turn(3, "user", "mine")];
    await comeBack("other");
    await tell(failed("other"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers nothing after a reload for a run the server's answer told apart", async () => {
    const { say, answer, tell } = await waiting();
    await say("mine");
    await tell(started("other"));
    await answer(0, "x1");
    rows = [...rows, turn(3, "user", "mine")];
    status = ended("failed", "other");
    await open();
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });

  it("offers nothing after coming back for a run seen while the message was refused", async () => {
    const { say, refuse, tell } = await waiting();
    await say("mine");
    await tell(started("other"));
    await refuse();
    const refused = chat.messages.find((m) => m.text === "mine");
    act(() => chat.discard(refused?.id ?? ""));
    expect(screen.queryByText("mine")).toBeNull();
    rows = [...rows, turn(3, "user", "from elsewhere")];
    await comeBack("other");
    await tell(failed("other"));
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(again()).toBeNull();
  });

  it("does not go by the place in history for a run known not to be the last message's", async () => {
    const { say, answer, tell } = await waiting();
    await say("mine");
    await answer(0, "x1");
    await tell(started("other"));
    await tell(failed("other"));
    expect(failure()).not.toBeNull();
    expect(again()).toBeNull();
  });
});
