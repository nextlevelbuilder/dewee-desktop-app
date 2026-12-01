import type { AgentEvent } from "@dewee/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoHandlers, demoReply } from "./demo";

const target = { agentId: "super", sessionKey: "room:demo-test" };

describe("demo conversation handlers", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("registers only conversation methods; the agent directory is owned by the agents fixtures", () => {
    expect(Object.keys(demoHandlers).sort()).toEqual(["chat.abort", "chat.history", "chat.send", "chat.session.status", "sessions.list"]);
  });

  it("streams a Vietnamese reply and stores both sides in history", async () => {
    const events: AgentEvent[] = [];
    const emit = (_: string, p: unknown) => events.push(p as AgentEvent);
    const sent = demoHandlers["chat.send"]!({ ...target, message: "Kiểm tra tồn kho giúp anh", stream: true }, emit);
    await vi.advanceTimersByTimeAsync(500);
    expect(await sent).toMatchObject({ status: "started" });
    await vi.advanceTimersByTimeAsync(20_000);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("run.started");
    expect(types).toContain("tool.call");
    expect(types.at(-1)).toBe("run.completed");
    expect(events.every((e) => e.sessionKey === target.sessionKey)).toBe(true);
    const text = events
      .filter((e) => e.type === "chunk")
      .map((e) => e.payload?.content)
      .join("");
    expect(text).toBe(demoReply("tồn kho").text);
    const history = (await demoHandlers["chat.history"]!(target, emit)) as { messages: { role: string }[] };
    expect(history.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("stops a running answer and reports cancellation", async () => {
    const events: AgentEvent[] = [];
    const emit = (_: string, p: unknown) => events.push(p as AgentEvent);
    const key = { ...target, sessionKey: "room:demo-stop" };
    const sent = demoHandlers["chat.send"]!({ ...key, message: "xin chào" }, emit);
    await vi.advanceTimersByTimeAsync(2_500);
    await sent;
    expect(await demoHandlers["chat.session.status"]!(key, emit)).toMatchObject({ status: "running" });
    expect(await demoHandlers["chat.abort"]!(key, emit)).toEqual({ aborted: true });
    expect(events.at(-1)?.type).toBe("run.cancelled");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(events.at(-1)?.type).toBe("run.cancelled");
  });

  it("refuses requests without a target or message", async () => {
    const emit = () => {};
    expect(() => demoHandlers["chat.history"]!({}, emit)).toThrow(/agentId and sessionKey/);
    await expect(Promise.resolve().then(() => demoHandlers["chat.send"]!({ ...target, message: "  " }, emit))).rejects.toThrow(/message/);
  });
});
