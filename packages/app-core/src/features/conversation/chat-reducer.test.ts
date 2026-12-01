import { type AgentEvent, RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import {
  type ChatAction,
  type ChatState,
  chatReducer,
  classifySendFailure,
  initialChatState,
  isRunActive,
  visibleMessages,
} from "./chat-reducer";
import type { ChatMessage } from "./types";

const KEY = "room:a";
const ev = (type: AgentEvent["type"], payload?: AgentEvent["payload"], extra: Partial<AgentEvent> = {}): ChatAction => ({
  type: "event",
  event: { type, runId: "r1", sessionKey: KEY, payload, ...extra },
  sessionKey: KEY,
  agentName: "Super Agent",
  at: 1000,
});
const run = (state: ChatState, ...actions: ChatAction[]) => actions.reduce(chatReducer, state);
const me = { kind: "me" as const, name: "Duy" };

describe("chatReducer streaming", () => {
  it("streams chunks into one agent message on completion", () => {
    const s = run(initialChatState, ev("run.started"), ev("thinking"), ev("chunk", { content: "Xin " }), ev("chunk", { content: "chào" }));
    expect(s.run?.text).toBe("Xin chào");
    expect(s.run?.thinking).toBe(false);
    expect(isRunActive(s.run)).toBe(true);
    const done = chatReducer(s, ev("run.completed"));
    expect(done.run).toBeNull();
    expect(done.local).toHaveLength(1);
    expect(done.local[0]).toMatchObject({ text: "Xin chào", author: { kind: "agent", name: "Super Agent" } });
  });

  it("ignores events for other sessions and events without a session", () => {
    const other = run(initialChatState, ev("chunk", { content: "x" }, { sessionKey: "room:b" }));
    expect(other).toBe(initialChatState);
    const none = run(initialChatState, ev("chunk", { content: "x" }, { sessionKey: undefined }));
    expect(none).toBe(initialChatState);
  });

  it("ignores late events from an older run", () => {
    const s = run(initialChatState, ev("run.started", undefined, { runId: "r2" }), ev("chunk", { content: "old" }, { runId: "r1" }));
    expect(s.run?.text).toBe("");
  });

  it("tracks tool calls by id without exposing arguments", () => {
    const s = run(
      initialChatState,
      ev("run.started"),
      ev("tool.call", { id: "t1", name: "kho.read", arguments: { secret: 1 } }),
      ev("tool.result", { id: "t1" }),
    );
    expect(s.run?.tools).toEqual([{ id: "t1", name: "kho.read", done: true }]);
  });

  it("commits block replies and final messages, keeping the run open", () => {
    const s = run(
      initialChatState,
      ev("run.started"),
      ev("chunk", { content: "a" }),
      ev("block.reply", { content: "Block A" }),
      ev("message", { content: "Final" }),
    );
    expect(s.local.map((m) => m.text)).toEqual(["Block A", "Final"]);
    expect(s.run?.text).toBe("");
    expect(chatReducer(s, ev("run.completed")).local).toHaveLength(2);
  });

  it("restarts the partial answer on retry and counts attempts", () => {
    const s = run(initialChatState, ev("run.started"), ev("chunk", { content: "partial" }), ev("run.retrying", { attempt: 2 }));
    expect(s.run).toMatchObject({ status: "retrying", attempt: 2, text: "" });
  });

  it("keeps partial text marked as failed and shows the failure", () => {
    const s = run(
      initialChatState,
      ev("run.started"),
      ev("chunk", { content: "half" }),
      ev("run.failed", { error: "provider unreachable" }),
    );
    expect(s.local[0]).toMatchObject({ text: "half", interrupted: "failed" });
    expect(s.run).toMatchObject({ status: "failed", error: "provider unreachable" });
    expect(isRunActive(s.run)).toBe(false);
    // Late chunks of the failed run never resurrect it.
    expect(chatReducer(s, ev("chunk", { content: "late" }))).toBe(s);
    expect(chatReducer(s, { type: "dismissRun" }).run).toBeNull();
  });

  it("stops: stopping state, then cancelled with partial text kept", () => {
    let s = run(initialChatState, ev("run.started"), ev("chunk", { content: "Đang" }), { type: "stopRequested" });
    expect(s.run?.status).toBe("stopping");
    expect(chatReducer(s, { type: "stopFailed" }).run?.status).toBe("running");
    s = chatReducer(s, ev("run.cancelled"));
    expect(s.local[0]).toMatchObject({ text: "Đang", interrupted: "stopped" });
    expect(s.run?.status).toBe("cancelled");
  });

  it("resumes a run reported by the server without overriding a live one", () => {
    const s = chatReducer(initialChatState, { type: "resume", runId: "r9" });
    expect(s.run).toMatchObject({ runId: "r9", status: "running" });
    expect(chatReducer(s, { type: "resume", runId: "other" })).toBe(s);
  });
});

describe("chatReducer outbox", () => {
  const send = (id: string, queued = false): ChatAction => ({ type: "send", id, text: `hi ${id}`, at: 5, author: me, queued });

  it("adds sending and queued messages after history", () => {
    const history: ChatMessage[] = [{ id: "h1", author: me, text: "old", at: 1 }];
    const s = run(initialChatState, { type: "history", messages: history }, send("a"), send("b", true));
    expect(visibleMessages(s).map((m) => m.delivery ?? "history")).toEqual(["history", "sending", "queued"]);
  });

  it("drops confirmed local messages when history reloads but keeps unconfirmed ones", () => {
    let s = run(initialChatState, send("a"), send("b"), send("c", true), { type: "delivery", id: "a", delivery: "sent" });
    s = run(s, { type: "delivery", id: "b", delivery: "unknown" }, ev("run.started"), ev("chunk", { content: "x" }), ev("run.completed"));
    const reloaded = chatReducer(s, { type: "history", messages: [] });
    expect(reloaded.local.map((m) => m.id)).toEqual(["b", "c"]);
  });

  it("removes discarded messages and resets on a new conversation", () => {
    const s = run(initialChatState, send("a"), { type: "remove", id: "a" });
    expect(s.local).toHaveLength(0);
    expect(run(initialChatState, send("a"), { type: "reset" })).toEqual(initialChatState);
  });
});

describe("classifySendFailure", () => {
  it("treats a server refusal as failed and anything else as unknown", () => {
    const refused = new RpcError({ code: "FORBIDDEN", message: "no" });
    expect(classifySendFailure(refused, true)).toBe("failed");
    expect(classifySendFailure(refused, false)).toBe("unknown");
    expect(classifySendFailure(new Error("socket closed"), true)).toBe("unknown");
  });
});
