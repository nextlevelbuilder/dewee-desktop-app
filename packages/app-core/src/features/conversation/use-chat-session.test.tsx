// @vitest-environment jsdom
import {
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { useChatSession } from "./use-chat-session";

const target = { agentId: "a1", sessionKey: "s1", agentName: "Agent" };

function harness(handlers: Record<string, FixtureHandler>, initial: ConnectionState = "connected") {
  const base = createFixtureTransport(handlers);
  const states = new Emitter<ConnectionState>();
  let state = initial;
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  const setState = (s: ConnectionState) => {
    state = s;
    states.emit(s);
  };
  useSession.getState().setSession({ id: "me", name: "Duy" }, null);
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
  return { setState, ...renderHook(() => useChatSession(target), { wrapper }) };
}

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
