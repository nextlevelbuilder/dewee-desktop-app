// @vitest-environment jsdom
import {
  ClientError,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  memoryStorage,
  type RequestOptions,
  RpcError,
  type Transport,
} from "@dewee/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { readFailure } from "../../shared/read-failure";
import { useSession } from "../../shell/session";
import { resetAccountState } from "../start/session-observer";
import { keepImage, keptImage } from "./delivered-image-store";
import { discardUnsettled } from "./unsettled";
import { type ChatTarget, useChatSession } from "./use-chat-session";

// No hook or unsent message from one test reaches the next (they live in module stores).
afterEach(() => {
  cleanup();
  discardUnsettled();
});

const target = { agentId: "a1", sessionKey: "s1", agentName: "Agent" };

/** Hands the test the query client its hook runs under. */
function GrabClient({ onClient }: { onClient(client: QueryClient): void }) {
  onClient(useQueryClient());
  return null;
}

function harness(handlers: Record<string, FixtureHandler>, initial: ConnectionState = "connected", chatTarget: ChatTarget = target) {
  const base = createFixtureTransport(handlers);
  const states = new Emitter<ConnectionState>();
  let state = initial;
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  const setState = (s: ConnectionState) => {
    state = s;
    states.emit(s);
  };
  useSession.getState().setSession({ id: "me", name: "Duy" }, null);
  let queryClient: QueryClient | undefined;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport,
        capabilities: createCapabilities({ chat: "live", "run-status": "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <GrabClient
        onClient={(c) => {
          queryClient = c;
        }}
      />
      {children}
    </RuntimeProvider>
  );
  const rendered = renderHook((open: ChatTarget) => useChatSession(open), { wrapper, initialProps: chatTarget });
  const client = () => {
    if (!queryClient) throw new Error("no query client");
    return queryClient;
  };
  return { setState, client, ...rendered };
}

describe("images agents delivered", () => {
  const scope = { workspaceId: "w1", sessionKey: "s1" };
  const path = "/v1/files/chart.png";

  it.each<[string, (rerender: (t: ChatTarget) => void) => void]>([
    ["conversation", (rerender) => rerender({ ...target, sessionKey: "s2" })],
    ["workspace", () => useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "w2", name: "Other" })],
    ["account", () => useSession.getState().setSession({ id: "you", name: "Lan" }, null)],
  ])("are forgotten when the %s changes, and kept until then", async (_, change) => {
    const { result, rerender } = harness({ "chat.history": () => ({ messages: [] }) });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    keepImage("reader", scope, path, { blob: new Blob(["x"]) });
    rerender({ ...target });
    expect(keptImage("reader", scope, path)).toBeDefined();
    act(() => change(rerender));
    expect(keptImage("reader", scope, path)).toBeUndefined();
  });
});

describe("a run this page started itself", () => {
  it("is not read again as a late-joined run when its start named no run yet", async () => {
    let reads = 0;
    let emitRun: ((event: string, payload: unknown) => void) | null = null;
    const { result } = harness({
      "chat.history": () => {
        reads++;
        return { messages: [] };
      },
      "chat.send": (_p, emit) => {
        // The start names no run; its end does.
        emit("agent", { type: "run.started", sessionKey: "s1", agentId: "a1" });
        emitRun = emit;
        return {};
      },
    });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("sent"));
    const before = reads;
    act(() => {
      emitRun?.("agent", { type: "chunk", runId: "r1", sessionKey: "s1", agentId: "a1", payload: { content: "Chào" } });
      emitRun?.("agent", { type: "run.completed", runId: "r1", sessionKey: "s1", agentId: "a1" });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(reads).toBe(before);
    expect(result.current.messages.at(-1)?.text).toBe("Chào");
  });
});

describe("useChatSession outbox", () => {
  it("queues while offline and sends once connected", async () => {
    const send = vi.fn((_params: unknown) => ({ runId: "r1" }));
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send }, "offline");
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    expect(result.current.messages.at(-1)?.delivery).toBe("queued");
    expect(send).not.toHaveBeenCalled();
    act(() => setState("connected"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("sent"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual({ agentId: "a1", sessionKey: "s1", message: "xin chào", stream: true });
  });

  it("reconciles an unknown outcome with history instead of sending twice", async () => {
    let stored: unknown[] = [];
    const send = vi.fn(() => {
      // The server stored the message, but the reply was lost on the way back.
      stored = [{ role: "user", content: "báo giá", author: { id: "me", name: "Duy" }, timestamp: Date.now() }];
      throw new Error("socket closed");
    });
    const { result } = harness({ "chat.history": () => ({ messages: stored }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    const id = result.current.messages.at(-1)!.id;
    await act(() => result.current.retry(id));
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({ text: "báo giá", author: { kind: "me" } });
    expect(result.current.messages[0]?.delivery).toBeUndefined();
  });

  it("surfaces a hidden message whose send ends unknown, without resending until the user checks", async () => {
    let stored: unknown[] = [];
    let fail: (e: Error) => void = () => {};
    const send = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          // The server stored it, but the reply never comes back cleanly.
          stored = [{ role: "user", content: "báo giá", author: { id: "me", name: "Duy" } }];
          fail = reject;
        }),
    );
    const { result } = harness({ "chat.history": () => ({ messages: stored }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    // History shows a matching copy while the send is in flight: the local one is hidden.
    await act(() => result.current.reloadHistory());
    await waitFor(() => expect(result.current.messages.map((m) => m.delivery)).toEqual([undefined]));

    act(() => fail(new Error("socket closed")));
    await waitFor(() => expect(result.current.messages.at(-1)).toMatchObject({ delivery: "unknown", unconfirmed: true }));
    const id = result.current.messages.at(-1)!.id;

    // Another history load does not settle it, and nothing is resent on its own.
    await act(() => result.current.reloadHistory());
    await new Promise((r) => setTimeout(r, 20));
    expect(result.current.messages.at(-1)).toMatchObject({ id, delivery: "unknown", unconfirmed: true });
    expect(send).toHaveBeenCalledTimes(1);

    // The user's check finds it in history and retires the local copy, still without resending.
    await act(() => result.current.retry(id));
    await waitFor(() => expect(result.current.messages.map((m) => m.delivery)).toEqual([undefined]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("names its session as the person's own only in their own conversation, where agent file links open", async () => {
    const own = harness({ "chat.history": () => ({ messages: [] }) }, "connected", { ...target, ownSession: true });
    await waitFor(() => expect(own.result.current.historyStatus).toBe("success"));
    expect(own.result.current.ownSessionKey).toBe("s1");
    own.unmount();
    // A shared room, or a conversation not in the person's own list.
    for (const shared of [target, { ...target, ownSession: false, routing: true }]) {
      const room = harness({ "chat.history": () => ({ messages: [] }) }, "connected", shared);
      await waitFor(() => expect(room.result.current.historyStatus).toBe("success"));
      expect(room.result.current.ownSessionKey).toBeUndefined();
      room.unmount();
    }
  });

  it("never treats a colleague's identical message as my landed copy, even in my own session", async () => {
    let stored: unknown[] = [];
    const send = vi.fn(() => {
      if (send.mock.calls.length === 1) {
        // My send was lost; meanwhile a colleague posted the same words.
        stored = [{ role: "user", content: "báo giá", author: { id: "lan", name: "Lan" } }];
        throw new Error("socket closed");
      }
      return { runId: "r2" };
    });
    const { result } = harness({ "chat.history": () => ({ messages: stored }), "chat.send": send }, "connected", {
      ...target,
      ownSession: true,
    });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    await act(() => result.current.retry(result.current.messages.at(-1)!.id));
    // History holds no copy of mine, so the check leads to exactly one resend.
    expect(send).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.messages.find((m) => m.author.kind === "person")?.author.name).toBe("Lan"));
  });

  it("keeps an uncertain message unsent when the history check itself fails", async () => {
    let historyDown = false;
    const send = vi.fn(() => {
      throw new Error("socket closed");
    });
    const { result } = harness({
      "chat.history": () => {
        if (historyDown) throw new RpcError({ code: "UNAVAILABLE", message: "history is down" });
        return { messages: [] };
      },
      "chat.send": send,
    });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    historyDown = true;
    const id = result.current.messages.at(-1)!.id;
    await act(() => result.current.retry(id));
    // The check could not complete, so the message may or may not have landed: never send it again.
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages.at(-1)).toMatchObject({ id, delivery: "unknown", checkFailed: true });
  });

  it("does not offer a resend the server refused for good", async () => {
    const send = vi.fn(() => {
      throw new RpcError({ code: "PERMISSION_DENIED", message: "You can't post here" });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    const m = result.current.messages.at(-1)!;
    expect(m.failure).toMatchObject({ retryable: false, refused: "denied" });
    // Only the kind is kept: the server's words never reach the message.
    expect(JSON.stringify(m.failure)).not.toContain("You can't post here");
    await act(() => result.current.retry(m.id));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps a refusal this client wrote by its reason, so it is shown in the person's language", async () => {
    const send = vi.fn(() => {
      throw new ClientError("not-on-web", {
        code: "METHOD_NOT_FOUND",
        message: "This is not available on the web.",
      });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    expect(result.current.messages.at(-1)?.failure).toEqual({ retryable: false, clientReason: "not-on-web" });
  });
  it("cancels a history read that is still waiting when the conversation closes", async () => {
    let signal: AbortSignal | undefined;
    const { unmount } = harness({
      "chat.history": (_params, _emit, options) => {
        signal = options?.signal;
        return new Promise(() => {});
      },
    });
    await waitFor(() => expect(signal).toBeDefined());
    expect(signal?.aborted).toBe(false);
    unmount();
    await waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it("does not send a rate-limited message again before the wait the server asked for", async () => {
    const send = vi.fn(() => {
      if (send.mock.calls.length === 1)
        throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 5_000 });
      return { runId: "r2" };
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    const id = result.current.messages.at(-1)!.id;
    await act(() => result.current.retry(id));
    expect(send).toHaveBeenCalledTimes(1);
    const later = Date.now() + 6_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await act(() => result.current.retry(id));
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("waits as long as an unflagged rate limit asked before checking and sending again, with the outcome still unknown", async () => {
    // What the web relay produces: RATE_LIMITED with a wait and no retryable flag.
    const send = vi.fn(() => {
      if (send.mock.calls.length === 1) throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryAfterMs: 5_000 });
      return { runId: "r2" };
    });
    const history = vi.fn(() => ({ messages: [] }));
    const { result } = harness({ "chat.history": history, "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    const m = result.current.messages.at(-1)!;
    // Unknown, not refused: the history check still comes first, after the wait.
    expect(m.failure?.retryAt).toBeGreaterThan(Date.now() + 4_000);
    const reads = history.mock.calls.length;
    await act(() => result.current.retry(m.id));
    expect(history).toHaveBeenCalledTimes(reads);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages.at(-1)).toMatchObject({ id: m.id, delivery: "unknown", failure: { retryAt: m.failure?.retryAt } });
    const later = Date.now() + 6_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await act(() => result.current.retry(m.id));
      expect(history).toHaveBeenCalledTimes(reads + 1);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("asks for a fresh history when a person checks an unknown message", async () => {
    const send = vi.fn(() => {
      throw new Error("socket closed");
    });
    const history = vi.fn((_params: unknown, _emit: unknown, _options?: RequestOptions) => ({ messages: [] }));
    const { result } = harness({ "chat.history": history, "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    const reads = history.mock.calls.length;
    await act(() => result.current.retry(result.current.messages.at(-1)!.id));
    expect(history).toHaveBeenCalledTimes(reads + 1);
    expect(history.mock.calls[reads]?.[2]).toMatchObject({ fresh: true });
    // The screen's own load is not a person's press.
    expect(history.mock.calls[0]?.[2]?.fresh).toBeUndefined();
  });

  it("does not write a check's answer back into the cache once its account signed out", async () => {
    let held: ((v: unknown) => void) | null = null;
    const send = vi.fn(() => {
      throw new Error("socket closed");
    });
    const history = vi.fn(() => {
      if (!holdNext) return { messages: [] };
      holdNext = false;
      return new Promise((resolve) => {
        held = resolve;
      });
    });
    let holdNext = false;
    const { result, client } = harness({ "chat.history": history, "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    const key = ["conversation", "-:me", "chat.history", "a1", "s1"];
    expect(client().getQueryData(key)).toBeDefined();
    holdNext = true;
    let checked: Promise<void> | undefined;
    act(() => {
      checked = result.current.retry(result.current.messages.at(-1)!.id);
    });
    await waitFor(() => expect(held).not.toBeNull());
    // Sign-out is confirmed while the check's read is in flight.
    act(() => resetAccountState(client(), null));
    expect(client().getQueryData(key)).toBeUndefined();
    await act(async () => {
      held?.({ messages: [{ role: "user", content: "riêng tư", author: { id: "me", name: "Duy" } }] });
      await checked;
    });
    expect(client().getQueryData(key)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("reports denied history without retrying it", async () => {
    const history = vi.fn(() => {
      throw new RpcError({ code: "PERMISSION_DENIED", message: "no access" });
    });
    const { result } = harness({ "chat.history": history });
    await waitFor(() => expect(result.current.historyStatus).toBe("error"));
    expect(readFailure(result.current.historyError, "connected")).toMatchObject({ kind: "denied", retryable: false });
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("re-checks the run on reconnect and clears one that ended while offline", async () => {
    let running = true;
    const status = vi.fn(() => (running ? { status: "running", runId: "r1" } : { status: "idle" }));
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.session.status": status });
    await waitFor(() => expect(result.current.run?.runId).toBe("r1"));
    act(() => setState("offline"));
    // The end event was lost while offline.
    running = false;
    act(() => setState("connected"));
    await waitFor(() => expect(result.current.run).toBeNull());
    expect(status).toHaveBeenCalledTimes(2);
  });

  it("asks the agent that failed again, and never re-routes without room routing", async () => {
    for (const routing of [true, false]) {
      let emitRef: (e: string, p: unknown) => void = () => {};
      const send = vi.fn((_params: unknown, emit: (e: string, p: unknown) => void) => {
        emitRef = emit;
        return { runId: "r1" };
      });
      const { result, unmount } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send }, "connected", {
        ...target,
        routing,
      });
      await waitFor(() => expect(result.current.historyStatus).toBe("success"));
      act(() => result.current.send("kiểm tra tồn kho"));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      // Another agent in the same conversation picked the question up and failed.
      act(() => {
        emitRef("agent", { type: "run.started", runId: "r1", sessionKey: "s1", agentId: "a2" });
        emitRef("agent", { type: "run.failed", runId: "r1", sessionKey: "s1", agentId: "a2", payload: { error: "timeout" } });
      });
      expect(result.current.run).toMatchObject({ status: "failed", agentId: "a2" });
      act(() => result.current.retryRun?.());
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[1]?.[0]).toMatchObject({ agentId: routing ? "a2" : "a1", message: "kiểm tra tồn kho" });
      unmount();
    }
  });

  it("starts clean when the workspace or account changes", async () => {
    const send = vi.fn((_params: unknown) => ({ runId: "r1" }));
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send }, "offline");
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("draft for workspace A"));
    expect(result.current.messages).toHaveLength(1);
    act(() => useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws-b", name: "B" }));
    await waitFor(() => expect(result.current.messages).toHaveLength(0));
    expect(send).not.toHaveBeenCalled();
  });

  it("does not show a message twice when history and the send reply cross on reconnect", async () => {
    let stored: unknown[] = [];
    const send = vi.fn((params: unknown) => {
      stored = [{ role: "user", content: (params as { message: string }).message, author: { id: "me", name: "Duy" } }];
      return { runId: "r1" };
    });
    const { result, setState } = harness({ "chat.history": () => ({ messages: stored }), "chat.send": send }, "offline");
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    act(() => setState("connected"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await act(() => result.current.reloadHistory());
    // Once history holds the message, the local copy goes in the same update: one copy, from history.
    await waitFor(() => expect(result.current.messages[0]?.delivery).toBeUndefined());
    expect(result.current.messages.filter((m) => m.text === "xin chào")).toHaveLength(1);
  });

  it("streams agent events for this session only", async () => {
    let emitRef: (e: string, p: unknown) => void = () => {};
    const { result } = harness({
      "chat.history": () => ({ messages: [] }),
      "chat.send": (_p, emit) => {
        emitRef = emit;
        return { runId: "r1" };
      },
    });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("hi"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("sent"));
    act(() => {
      emitRef("agent", { type: "run.started", runId: "r1", sessionKey: "s1" });
      emitRef("agent", { type: "chunk", runId: "r1", sessionKey: "other", payload: { content: "leak" } });
      emitRef("agent", { type: "chunk", runId: "r1", sessionKey: "s1", payload: { content: "Chào anh" } });
    });
    expect(result.current.run?.text).toBe("Chào anh");
    act(() => emitRef("agent", { type: "run.completed", runId: "r1", sessionKey: "s1" }));
    expect(result.current.run).toBeNull();
    expect(result.current.messages.at(-1)).toMatchObject({ text: "Chào anh", author: { kind: "agent", name: "Agent" } });
  });
});
