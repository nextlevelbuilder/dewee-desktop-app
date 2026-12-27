// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  type RequestOptions,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { MessageList, type OlderMessages } from "./message-list";
import { parseHistoryPage } from "./parse";
import type { ChatMessage } from "./types";
import { discardUnsettled } from "./unsettled";
import { type ChatTarget, useChatSession } from "./use-chat-session";

afterEach(() => {
  cleanup();
  discardUnsettled();
});

const msg = (id: string, text = id, kind: "me" | "agent" = "agent"): ChatMessage => ({ id, author: { kind, name: "" }, text });
const ids = (list: { id: string }[]) => list.map((m) => m.id);

describe("parseHistoryPage", () => {
  it("keeps a position the transport handed out, and the reset mark", () => {
    expect(parseHistoryPage({ messages: [], before: "250", reset: true })).toEqual({ messages: [], before: "250", reset: true });
    expect(parseHistoryPage({ messages: [] })).toEqual({ messages: [] });
  });

  it("offers nothing older for a position that is not a short string", () => {
    for (const before of [250, "", "x".repeat(65), null, {}]) {
      expect(parseHistoryPage({ messages: [], before })).toEqual({ messages: [] });
    }
    expect(parseHistoryPage({ messages: [], reset: "yes" })).toEqual({ messages: [] });
    // A bare array (transports without paging) has no position.
    expect(parseHistoryPage([])).toEqual({ messages: [] });
  });
});

describe("earlier pages in the chat state", () => {
  const withHistory = chatReducer(initialChatState, { type: "history", messages: [msg("m4"), msg("m5")] });

  it("pins where the newest read starts, and prepends pages read from where the next one starts", () => {
    const pinned = chatReducer(withHistory, { type: "pin", floor: "4" });
    expect(pinned.older).toEqual({ messages: [], before: "4", floor: "4" });
    // A second pin keeps the first.
    expect(chatReducer(pinned, { type: "pin", floor: "9" }).older?.floor).toBe("4");
    const one = chatReducer(pinned, { type: "older", from: "4", messages: [msg("m2"), msg("m3")], before: "2" });
    const two = chatReducer(one, { type: "older", from: "2", messages: [msg("m0"), msg("m1")] });
    expect(ids(visibleMessages(two))).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(two.older?.before).toBeUndefined();
    expect(two.older?.floor).toBe("4");
  });

  it("ignores a page read from a position that is no longer where the next page starts", () => {
    const one = chatReducer(chatReducer(withHistory, { type: "pin", floor: "4" }), {
      type: "older",
      from: "4",
      messages: [msg("m2"), msg("m3")],
      before: "2",
    });
    expect(chatReducer(one, { type: "older", from: "4", messages: [msg("m2"), msg("m3")], before: "2" })).toBe(one);
    // Without a pin (a new conversation, say) nothing is applied.
    expect(chatReducer(withHistory, { type: "older", from: "4", messages: [msg("m3")] })).toBe(withHistory);
  });

  it("shows a message the newest read also returned only once, where that read puts it", () => {
    const s = chatReducer(chatReducer(withHistory, { type: "pin", floor: "4" }), {
      type: "older",
      from: "4",
      messages: [msg("m3"), msg("m4")],
      before: "3",
    });
    expect(ids(visibleMessages(s))).toEqual(["m3", "m4", "m5"]);
  });

  it("drops earlier pages on a new conversation or when told to, and keeps them across newest reads", () => {
    const s = chatReducer(chatReducer(withHistory, { type: "pin", floor: "4" }), { type: "older", from: "4", messages: [msg("m3")] });
    expect(chatReducer(s, { type: "history", messages: [msg("m4"), msg("m5"), msg("m6")] }).older?.messages).toHaveLength(1);
    expect(chatReducer(s, { type: "reset", owner: "o2" }).older).toBeUndefined();
    expect(chatReducer(s, { type: "dropOlder" }).older).toBeUndefined();
    expect(chatReducer(s, { type: "retag", owner: "o1-verified" }).older?.messages).toHaveLength(1);
  });

  it("never counts an earlier page when telling whether a message of this device landed", () => {
    // "hello" was sent once before, long ago; the copy sent now is not in the newest read yet.
    let s = chatReducer(withHistory, { type: "send", id: "c1", text: "hello", at: 1, author: { kind: "me", name: "" }, queued: false });
    s = chatReducer(s, { type: "delivery", id: "c1", delivery: "sent" });
    s = chatReducer(s, { type: "pin", floor: "4" });
    s = chatReducer(s, { type: "older", from: "4", messages: [msg("m1", "hello", "me")] });
    s = chatReducer(s, { type: "history", messages: [msg("m4"), msg("m5")] });
    expect(s.local.map((m) => m.id)).toEqual(["c1"]);
  });
});

/**
 * A conversation log served the way the web transport answers `chat.history`: the newest
 * `page` entries, `{before}` for the page before a position, `{since}` from a kept start, and
 * `reset` when that start is past the end. `before` is absent at the start of the log.
 */
function pagedLog(initial: number, page = 3) {
  let length = initial;
  const calls: Array<Record<string, unknown>> = [];
  let words = "#";
  const entry = (i: number) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", content: `${words}${i}` });
  const answer = (start: number, end: number) => ({
    messages: Array.from({ length: Math.max(0, end - start) }, (_, k) => entry(start + k)),
    ...(start > 0 ? { before: String(start) } : {}),
  });
  const newest = () => answer(Math.max(0, length - page), length);
  const handler: FixtureHandler = (params) => {
    const p = params as { before?: string; since?: string };
    calls.push({ ...p });
    if (p.before !== undefined) {
      const b = Number(p.before);
      if (b > length) return { messages: [], reset: true };
      return answer(Math.max(0, b - page), b);
    }
    if (p.since !== undefined) {
      const s = Number(p.since);
      return s > length ? { ...newest(), reset: true } : answer(s, length);
    }
    return newest();
  };
  return {
    handler,
    calls,
    /** The log was cut and grew back: the same positions now hold other words. */
    rewrite: (prefix: string) => {
      words = prefix;
    },
    setLength: (n: number) => {
      length = n;
    },
  };
}

const T1: ChatTarget = { agentId: "a1", sessionKey: "s1", agentName: "Agent" };
const T2: ChatTarget = { agentId: "a1", sessionKey: "s2", agentName: "Agent" };

function harness(handlers: Record<string, FixtureHandler>, initial: ChatTarget = T1, ignoreSignal = false) {
  const base = createFixtureTransport(handlers);
  const transport: Transport = {
    ...base,
    state: () => "connected",
    // A transport that cannot stop a read once sent (it answers anyway).
    request: (method, params, options) => base.request(method, params, ignoreSignal ? { ...options, signal: undefined } : options),
  };
  useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws-a", name: "A" });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport,
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      {children}
    </RuntimeProvider>
  );
  return renderHook((t: ChatTarget) => useChatSession(t), { wrapper, initialProps: initial });
}

const texts = (messages: ChatMessage[]) => messages.map((m) => m.text);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => `#${from + k}`);

describe("useChatSession earlier messages", () => {
  it("offers nothing when the newest read starts the conversation, or the transport cannot page", async () => {
    const short = harness({ "chat.history": pagedLog(3).handler });
    await waitFor(() => expect(short.result.current.historyStatus).toBe("success"));
    expect(short.result.current.older).toBeUndefined();
    short.unmount();

    const plain = harness({ "chat.history": () => ({ messages: [{ role: "user", content: "hi" }] }) });
    await waitFor(() => expect(plain.result.current.historyStatus).toBe("success"));
    expect(plain.result.current.older).toBeUndefined();
  });

  it("reads earlier pages back to the first message, in order", async () => {
    const log = pagedLog(7);
    const { result } = harness({ "chat.history": log.handler });
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(4, 6)));
    expect(result.current.older).toMatchObject({ loading: false, failed: false });
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(range(1, 6));
    expect(log.calls.at(-1)).toEqual({ agentId: "a1", sessionKey: "s1", before: "4" });
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(range(0, 6));
    expect(log.calls.at(-1)).toMatchObject({ before: "1" });
    // The first message is shown: nothing older is offered.
    expect(result.current.older).toBeUndefined();
  });

  it("keeps the newest read starting where earlier pages end, so nothing falls between them", async () => {
    const log = pagedLog(7);
    const { result } = harness({ "chat.history": log.handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    // Four more messages arrive; a reload must not skip the ones between.
    log.setLength(11);
    await act(() => result.current.reloadHistory());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(1, 10)));
    expect(log.calls.at(-1)).toMatchObject({ since: "4" });
  });

  it("reads the newest page again from the kept start when a read begun earlier lands after the pin", async () => {
    const log = pagedLog(7);
    let hold: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      const p = params as { since?: string; before?: string };
      // The next plain reload is held until the earlier page was asked for.
      if (log.calls.length === 1 && !p.since && !p.before) {
        return new Promise((resolve) => {
          hold = () => resolve(log.handler(params, emit, options));
        });
      }
      return log.handler(params, emit, options);
    };
    const { result } = harness({ "chat.history": handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    log.setLength(11);
    let reload: Promise<unknown> = Promise.resolve();
    act(() => {
      reload = result.current.reloadHistory() as Promise<unknown>;
    });
    await waitFor(() => expect(hold).not.toBeNull());
    await act(() => result.current.older?.load());
    act(() => hold?.());
    await act(() => reload);
    // The held read started at 8 (a gap after #3 and before #8); it is read again from 4.
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(1, 10)));
    expect(log.calls.at(-1)).toMatchObject({ since: "4" });
  });

  it("checks an unconfirmed message against the same window the screen shows", async () => {
    const log = pagedLog(7);
    const send = vi.fn(() => {
      throw new Error("socket closed");
    });
    const { result } = harness({ "chat.history": log.handler, "chat.send": send });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    act(() => result.current.send("hello"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    const before = log.calls.length;
    await act(() => result.current.retry(result.current.messages.at(-1)!.id));
    const reads = log.calls.slice(before);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => c.since === "4")).toBe(true);
    expect(texts(result.current.messages).slice(0, 6)).toEqual(range(1, 6));
  });

  it("reads again from the kept start only once per answer, even when that read fails", async () => {
    const log = pagedLog(7);
    let held: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      const p = params as { since?: string; before?: string };
      if (p.since) {
        log.calls.push({ ...p });
        // Fails a moment later, so the screen sees the read in flight and then failed.
        return new Promise((_resolve, reject) => setTimeout(() => reject(new RpcError({ code: "PERMISSION_DENIED", message: "no" })), 10));
      }
      if (log.calls.length === 1 && !p.before) {
        return new Promise((resolve) => {
          held = () => resolve(log.handler(params, emit, options));
        });
      }
      return log.handler(params, emit, options);
    };
    const { result } = harness({ "chat.history": handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    log.setLength(11);
    act(() => void result.current.reloadHistory());
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => result.current.older?.load());
    act(() => held?.());
    await waitFor(() => expect(log.calls.filter((c) => c.since)).toHaveLength(1));
    await act(() => new Promise((r) => setTimeout(r, 200)));
    expect(log.calls.filter((c) => c.since)).toHaveLength(1);
  });

  it("never applies an answer for a conversation left meanwhile, even from a transport that answers anyway", async () => {
    const log = pagedLog(7);
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      const p = params as { sessionKey: string; before?: string };
      // The first conversation's earlier page answers late, saying its log was reset.
      if (p.sessionKey === "s1" && p.before) {
        return new Promise((resolve) => {
          release = () => resolve({ messages: [], reset: true });
        });
      }
      return log.handler(params, emit, options);
    };
    const { result, rerender } = harness({ "chat.history": handler }, T1, true);
    await waitFor(() => expect(result.current.older).toBeDefined());
    act(() => void result.current.older?.load());
    await waitFor(() => expect(result.current.older?.loading).toBe(true));
    rerender(T2);
    await waitFor(() => expect(result.current.older).toMatchObject({ loading: false }));
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(range(1, 6));
    const reads = log.calls.length;
    act(() => release?.());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    // The second conversation keeps its earlier page, and nothing is read again for it.
    expect(texts(result.current.messages)).toEqual(range(1, 6));
    expect(log.calls.length).toBe(reads);
  });

  it("drops earlier pages when the log was cut and grew back past where they end", async () => {
    const log = pagedLog(7);
    const { result } = harness({ "chat.history": log.handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(range(1, 6));
    // Same length and positions, other words: a log that was cut and grew back.
    log.rewrite("new ");
    await act(() => result.current.reloadHistory());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["new 4", "new 5", "new 6"]));
    // Offered again from the newest read, so earlier pages come from the log as it is now.
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(["new 1", "new 2", "new 3", "new 4", "new 5", "new 6"]);
  });

  it("drops earlier pages when the conversation's log was reset", async () => {
    const log = pagedLog(7);
    const { result } = harness({ "chat.history": log.handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    log.setLength(2);
    await act(() => result.current.reloadHistory());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(0, 1)));
    expect(result.current.older).toBeUndefined();
  });

  it("reads the newest page again when an earlier page reports a reset log", async () => {
    const log = pagedLog(7);
    const { result } = harness({ "chat.history": log.handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    log.setLength(2);
    await act(() => result.current.older?.load());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(0, 1)));
    expect(result.current.older).toBeUndefined();
  });

  it("keeps the failure of an earlier page in place, and its retry reads the same page", async () => {
    const log = pagedLog(7);
    let fail = true;
    const handler: FixtureHandler = (params, emit, options) => {
      if ((params as { before?: string }).before && fail) throw new Error("socket closed");
      return log.handler(params, emit, options);
    };
    const { result } = harness({ "chat.history": handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    expect(result.current.older).toMatchObject({ failed: true, loading: false });
    expect(texts(result.current.messages)).toEqual(range(4, 6));
    fail = false;
    await act(() => result.current.older?.load());
    expect(result.current.older?.failed).toBe(false);
    expect(texts(result.current.messages)).toEqual(range(1, 6));
  });

  it("stops an earlier page still loading when the conversation changes, and shows none of it", async () => {
    const log = pagedLog(7);
    let signal: AbortSignal | undefined;
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options?: RequestOptions) => {
      const p = params as { sessionKey: string; before?: string };
      if (p.sessionKey === "s1" && p.before) {
        signal = options?.signal;
        return new Promise((resolve) => {
          release = () => resolve(log.handler(params, emit, options));
        });
      }
      return log.handler(params, emit, options);
    };
    const { result, rerender } = harness({ "chat.history": handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    act(() => void result.current.older?.load());
    await waitFor(() => expect(result.current.older?.loading).toBe(true));
    rerender(T2);
    expect(signal?.aborted).toBe(true);
    act(() => release?.());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(4, 6)));
    // The other conversation starts with its own newest page and nothing loading.
    expect(result.current.older).toMatchObject({ loading: false, failed: false });
    expect(log.calls.filter((c) => c.sessionKey === "s2" && c.before)).toEqual([]);
    // Back in the first conversation: it starts from its newest page again.
    rerender(T1);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(4, 6)));
  });

  it("starts without earlier pages in another workspace, and never shows a page read for the last one", async () => {
    const log = pagedLog(7);
    let release: (() => void) | null = null;
    let signal: AbortSignal | undefined;
    const handler: FixtureHandler = (params, emit, options?: RequestOptions) => {
      if ((params as { before?: string }).before === "1") {
        signal = options?.signal;
        return new Promise((resolve) => {
          release = () => resolve(log.handler(params, emit, options));
        });
      }
      return log.handler(params, emit, options);
    };
    const { result } = harness({ "chat.history": handler });
    await waitFor(() => expect(result.current.older).toBeDefined());
    await act(() => result.current.older?.load());
    expect(texts(result.current.messages)).toEqual(range(1, 6));
    act(() => void result.current.older?.load());
    await waitFor(() => expect(result.current.older?.loading).toBe(true));
    act(() => useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws-b", name: "B" }));
    expect(signal?.aborted).toBe(true);
    act(() => release?.());
    await waitFor(() => expect(texts(result.current.messages)).toEqual(range(4, 6)));
    expect(result.current.older).toMatchObject({ loading: false });
    // The newest read in the new workspace starts fresh, not from the last workspace's kept start.
    expect(log.calls.at(-1)).not.toHaveProperty("since");
  });
});

describe("MessageList earlier messages", () => {
  const handlers = {};
  const list = (messages: ChatMessage[], older?: OlderMessages) => (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <MessageList
        label="Messages"
        messages={messages}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={handlers}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
        older={older}
      />
    </RuntimeProvider>
  );
  const control = (over: Partial<OlderMessages> = {}): OlderMessages => ({ loading: false, failed: false, load: vi.fn(), ...over });

  it("offers earlier messages above the log, says when it is loading, and explains a failure", () => {
    const older = control();
    const view = render(list([msg("m4")], older));
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    expect(older.load).toHaveBeenCalledTimes(1);
    const loading = control({ loading: true });
    view.rerender(list([msg("m4")], loading));
    const busy = screen.getByRole("button", { name: "Loading earlier messages…" });
    // Still focusable while loading, and a press then reads nothing more.
    expect(busy.hasAttribute("disabled")).toBe(false);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(busy.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(busy);
    expect(loading.load).not.toHaveBeenCalled();
    const failed = control({ failed: true });
    view.rerender(list([msg("m4")], failed));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't load earlier messages.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(failed.load).toHaveBeenCalledTimes(1);
    view.rerender(list([msg("m4")]));
    expect(screen.queryByRole("button", { name: /earlier/ })).toBeNull();
  });

  const region = () => document.querySelector('[aria-live="polite"]')?.textContent ?? "";

  it("says what arrived above, and keeps focus in the log when the control goes away", () => {
    const view = render(list([msg("m4", "four")], control()));
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    button.focus();
    view.rerender(list([msg("m4", "four")], control({ loading: true })));
    view.rerender(list([msg("m2"), msg("m3"), msg("m4", "four")], control()));
    expect(region().trim()).toBe("2 earlier messages loaded.");
    expect(document.activeElement).toBe(button);
    view.rerender(list([msg("m2"), msg("m3"), msg("m4", "four")], control({ loading: true })));
    view.rerender(list([msg("m1"), msg("m2"), msg("m3"), msg("m4", "four")]));
    expect(region().trim()).toBe("1 earlier message loaded. This is the start of the conversation.");
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Messages" }));
  });

  it("says one earlier message in the singular, and reads the same words again on the next load", () => {
    const view = render(list([msg("m4")], control()));
    view.rerender(list([msg("m4")], control({ loading: true })));
    view.rerender(list([msg("m3"), msg("m4")], control()));
    const first = region();
    expect(first.trim()).toBe("1 earlier message loaded.");
    view.rerender(list([msg("m3"), msg("m4")], control({ loading: true })));
    view.rerender(list([msg("m2"), msg("m3"), msg("m4")], control()));
    // The same words, but not the same text, so the live region speaks again.
    expect(region().trim()).toBe(first.trim());
    expect(region()).not.toBe(first);
  });

  it("says nothing when history lands above a message sent before it loaded", () => {
    const sent = { ...msg("c1", "hello", "me"), delivery: "sending" as const };
    const view = render(list([sent], control()));
    view.rerender(list([msg("m5"), msg("m6"), sent], control()));
    expect(region()).toBe("");
  });

  it("keeps focus in the log in a browser that reports the removed control as blurred", () => {
    const view = render(list([msg("m4")], control()));
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    button.focus();
    // Removing a focused element blurs it towards nothing.
    fireEvent.blur(button, { relatedTarget: null });
    view.rerender(list([msg("m3"), msg("m4")]));
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Messages" }));
  });

  it("leaves focus alone when the control goes away while focus is elsewhere", () => {
    const view = render(
      <>
        <button type="button">Elsewhere</button>
        {list([msg("m4")], control())}
      </>,
    );
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    button.focus();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    fireEvent.blur(button, { relatedTarget: elsewhere });
    elsewhere.focus();
    view.rerender(
      <>
        <button type="button">Elsewhere</button>
        {list([msg("m3"), msg("m4")])}
      </>,
    );
    expect(document.activeElement).toBe(elsewhere);
  });

  it("keeps the messages on screen in place when earlier ones are added above", () => {
    // jsdom has no layout: each message is 100px tall, and the log is 300px high.
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.querySelectorAll("li.msg").length * 100;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 300 });
    const place = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const log = this.closest("section");
      const at = [...(log?.querySelectorAll("li.msg") ?? [])].indexOf(this);
      const top = at < 0 || !log ? 0 : at * 100 - log.scrollTop;
      const height = at < 0 ? 300 : 100;
      return { top, bottom: top + height, height } as DOMRect;
    });
    try {
      const view = render(list([msg("m4"), msg("m5"), msg("m6"), msg("m7"), msg("m8")], control()));
      const log = screen.getByRole("region", { name: "Messages" });
      // The reader scrolled up near the top, half of the earliest message in view.
      log.scrollTop = 50;
      fireEvent.scroll(log);
      view.rerender(list([msg("m1"), msg("m2"), msg("m3"), msg("m4"), msg("m5"), msg("m6"), msg("m7"), msg("m8")], control()));
      // Three messages (300px) were added above: m4 stays where it was.
      expect(log.scrollTop).toBe(350);
      // A message added at the end (the reader is not at the bottom) moves nothing.
      log.scrollTop = 120;
      fireEvent.scroll(log);
      view.rerender(list([msg("m1"), msg("m2"), msg("m3"), msg("m4"), msg("m5"), msg("m6"), msg("m7"), msg("m8"), msg("m9")], control()));
      expect(log.scrollTop).toBe(120);
      // Another set of messages altogether (the log started over) is not anchored to the last.
      view.rerender(list([msg("x0"), msg("x1")], control()));
      expect(log.scrollTop).toBe(120);
    } finally {
      place.mockRestore();
      if (height) Object.defineProperty(HTMLElement.prototype, "scrollHeight", height);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
      if (client) Object.defineProperty(HTMLElement.prototype, "clientHeight", client);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    }
  });
});
