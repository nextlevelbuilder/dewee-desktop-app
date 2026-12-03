import { type AgentEvent, ClientError, NoAnswerError, RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import {
  type ChatAction,
  type ChatState,
  chatReducer,
  hasLanded,
  initialChatState,
  isRunActive,
  ownCount,
  visibleMessages,
} from "./chat-reducer";
import { failureReason, sendFailure } from "./errors";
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

  it("tracks tool calls by id without keeping tool names or arguments", () => {
    const s = run(
      initialChatState,
      ev("run.started"),
      ev("tool.call", { id: "t1", name: "kho.read", arguments: { secret: 1 } }),
      ev("tool.result", { id: "t1" }),
    );
    expect(s.run?.tools).toEqual([{ id: "t1", done: true }]);
  });

  it("clears an active run when the server reports it idle, but keeps a finished outcome", () => {
    const active = run(initialChatState, ev("run.started"));
    expect(chatReducer(active, { type: "serverIdle" }).run).toBeNull();
    const failed = run(initialChatState, ev("run.started"), ev("run.failed"));
    expect(chatReducer(failed, { type: "serverIdle" }).run?.status).toBe("failed");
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

  it("retires acknowledged messages once history holds them and keeps unconfirmed ones", () => {
    let s = run(initialChatState, send("a"), send("b"), send("c", true), { type: "delivery", id: "a", delivery: "sent" });
    s = run(s, { type: "delivery", id: "b", delivery: "unknown" }, ev("run.started"), ev("chunk", { content: "x" }), ev("run.completed"));
    // A history load that does not hold the acknowledged message yet keeps it on screen.
    expect(chatReducer(s, { type: "history", messages: [] }).local.map((m) => m.id)).toEqual(["a", "b", "c"]);
    const a = s.local.find((m) => m.id === "a")!;
    const reloaded = chatReducer(s, { type: "history", messages: [{ ...a, id: "h-a", delivery: undefined }] });
    expect(reloaded.local.map((m) => m.id)).toEqual(["b", "c"]);
  });

  it("removes discarded messages and resets on a new conversation", () => {
    const s = run(initialChatState, send("a"), { type: "remove", id: "a" });
    expect(s.local).toHaveLength(0);
    expect(run(initialChatState, send("a"), { type: "reset" })).toEqual(initialChatState);
  });
});

describe("reconciling without clocks", () => {
  const mine = (text: string, id = text): ChatMessage => ({ id, author: me, text });
  const sendText = (id: string, text: string): ChatAction => ({ type: "send", id, text, at: 5, author: me, queued: false });

  it("recognises the server's copy when it stores the words with other spacing, line endings or Unicode form", () => {
    const typed = "Gửi báo giá\r\n  cho  khách";
    // The server keeps decomposed Vietnamese characters, LF line endings and single spaces.
    const stored = "Gửi báo giá\ncho khách".normalize("NFD");
    const sent = run(initialChatState, sendText("x", typed), { type: "delivery", id: "x", delivery: "sent" });
    const after = run(sent, { type: "history", messages: [mine(stored, "h1")] });
    expect(after.local).toEqual([]);
    expect(visibleMessages(after)).toHaveLength(1);
    // Different words are a different message.
    const other = run(sent, { type: "history", messages: [mine("Gửi báo giá cho khách hàng", "h1")] });
    expect(other.local).toHaveLength(1);
  });

  describe("one rule whatever the timing", () => {
    const match: ChatAction = { type: "history", messages: [mine("ok", "h1")] };
    const empty: ChatAction = { type: "history", messages: [] };
    const outcome = (delivery: "sent" | "unknown" | "failed"): ChatAction => ({
      type: "delivery",
      id: "x",
      delivery,
      failure: delivery === "failed" ? { retryable: false, refused: "denied" } : undefined,
    });
    const both = (first: ChatAction[], second: ChatAction[]) => {
      const start = run(initialChatState, sendText("x", "ok"));
      return [run(start, ...first), run(start, ...second)] as const;
    };

    it("gives the same result when a matching history load comes before or after an unknown outcome", () => {
      const [replyFirst, historyFirst] = both([outcome("unknown"), match], [match, outcome("unknown")]);
      expect(historyFirst).toEqual(replyFirst);
      // Shown, marked, and never retired or resent by the match alone.
      expect(visibleMessages(replyFirst).at(-1)).toMatchObject({ id: "x", delivery: "unknown", unconfirmed: true });
    });

    it("gives the same result when a match appears and then disappears, in either order", () => {
      const [replyFirst, historyFirst] = both([outcome("unknown"), match, empty], [match, outcome("unknown"), empty]);
      expect(historyFirst).toEqual(replyFirst);
      expect(visibleMessages(replyFirst).at(-1)).toMatchObject({ id: "x", delivery: "unknown" });
      expect(replyFirst.local[0]?.unconfirmed).toBeUndefined();
    });

    it("retires an acknowledged message on a match in either order", () => {
      const [replyFirst, historyFirst] = both([outcome("sent"), match], [match, outcome("sent")]);
      expect(historyFirst).toEqual(replyFirst);
      expect(replyFirst.local).toEqual([]);
    });

    it("keeps a refused message with its reason on a match in either order", () => {
      const [replyFirst, historyFirst] = both([outcome("failed"), match], [match, outcome("failed")]);
      expect(historyFirst).toEqual(replyFirst);
      expect(visibleMessages(replyFirst).at(-1)).toMatchObject({ id: "x", delivery: "failed", failure: { refused: "denied" } });
    });
  });

  it("hides an in-flight copy once history holds one more matching message", () => {
    const sent = run({ ...initialChatState, history: [mine("ok", "h1")] }, sendText("x", "ok"));
    expect(sent.local[0]?.ownBefore).toBe(1);
    expect(visibleMessages(run(sent, { type: "history", messages: [mine("ok", "h1")] }))).toHaveLength(2);
    const landed = run(sent, { type: "history", messages: [mine("ok", "h1"), mine("ok", "h2")] });
    expect(visibleMessages(landed).map((m) => m.id)).toEqual(["h1", "h2"]);
    // Its own acknowledgement then retires it on the next history load.
    const acked = run(landed, { type: "delivery", id: "x", delivery: "sent" });
    expect(run(acked, { type: "history", messages: landed.history }).local).toHaveLength(0);
  });

  it("counts queued identical messages, so the second never looks delivered when the first lands", () => {
    const queue = (id: string): ChatAction => ({ type: "send", id, text: "ok", at: 5, author: me, queued: true });
    const two = run(run(initialChatState, queue("a")), queue("b"));
    expect(two.local.map((m) => m.ownBefore)).toEqual([0, 1]);
    // Back online: both go out, and history shows only the first.
    const sending = run(run(two, { type: "delivery", id: "a", delivery: "sending" }), { type: "delivery", id: "b", delivery: "sending" });
    const after = run(sending, { type: "history", messages: [mine("ok", "h1")] });
    expect(visibleMessages(after).map((m) => [m.id, m.delivery])).toEqual([
      ["h1", undefined],
      ["b", "sending"],
    ]);
  });

  it("brings back a hidden in-flight copy as unconfirmed when its send ends unknown, and keeps it until checked", () => {
    const sent = run(initialChatState, sendText("x", "ok"));
    const hidden = run(sent, { type: "history", messages: [mine("ok", "h1")] });
    expect(visibleMessages(hidden).map((m) => m.id)).toEqual(["h1"]);
    const unknown = run(hidden, { type: "delivery", id: "x", delivery: "unknown" });
    expect(visibleMessages(unknown).at(-1)).toMatchObject({ id: "x", delivery: "unknown", unconfirmed: true });
    expect(unknown.local[0]?.landed).toBeUndefined();
    // A later history load, even one that still seems to hold it, never settles it silently.
    const reloaded = run(unknown, { type: "history", messages: [mine("ok", "h1")] });
    expect(visibleMessages(reloaded).at(-1)).toMatchObject({ id: "x", delivery: "unknown", unconfirmed: true });
    // A failed check keeps the mark; the user's own check is what retires it.
    const checkFailed = run(reloaded, { type: "delivery", id: "x", delivery: "unknown", checkFailed: true });
    expect(checkFailed.local[0]).toMatchObject({ unconfirmed: true, checkFailed: true });
    // It is already counted in history, so a new identical message is not offset by it twice.
    expect(run(reloaded, sendText("y", "ok")).local.at(-1)?.ownBefore).toBe(1);
    // An ordinary unknown send that history never matched is not marked.
    expect(run(sent, { type: "delivery", id: "x", delivery: "unknown" }).local[0]?.unconfirmed).toBeUndefined();
  });

  it("brings back a hidden in-flight copy when the server refuses it", () => {
    const sent = run(initialChatState, sendText("x", "ok"));
    // A copy that looks like ours arrives while the send is still in flight.
    const hidden = run(sent, { type: "history", messages: [mine("ok", "h1")] });
    expect(visibleMessages(hidden).map((m) => m.id)).toEqual(["h1"]);
    const refused = run(hidden, { type: "delivery", id: "x", delivery: "failed", failure: { retryable: false, refused: "denied" } });
    expect(visibleMessages(refused).at(-1)).toMatchObject({ id: "x", delivery: "failed", failure: { refused: "denied" } });
    // A later history load keeps the refused message visible.
    expect(visibleMessages(run(refused, { type: "history", messages: hidden.history })).at(-1)?.id).toBe("x");
  });

  it("never counts a named colleague's identical message as ours, but counts an unattributed one", () => {
    const m = { ...mine("ok"), ownBefore: 0 };
    expect(hasLanded([{ id: "p", author: { kind: "person", name: "Mai" }, text: "ok" }], m)).toBe(false);
    expect(hasLanded([{ id: "p", author: { kind: "person", name: "" }, text: "ok" }], m)).toBe(true);
    expect(ownCount([mine("ok"), mine("other")], "ok")).toBe(1);
  });
});

describe("failureReason", () => {
  it("quotes a server's reason but never a message this client wrote for a missing answer", () => {
    expect(failureReason(new RpcError({ code: "PERMISSION_DENIED", message: "Not allowed here" }))).toBe("Not allowed here");
    expect(failureReason(new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee didn't answer in time." }))).toBeUndefined();
    expect(failureReason(new Error("socket closed"))).toBeUndefined();
  });

  it("never quotes a reason this client wrote itself, even from a copy of the error", () => {
    const noWorkspace = new ClientError("no-workspace", { code: "NOT_FOUND", message: "No workspace is open.", retryable: true });
    expect(failureReason(noWorkspace)).toBeUndefined();
    expect(failureReason({ ...noWorkspace })).toBeUndefined();
  });
});

describe("sendFailure", () => {
  const rpc = (code: string, extra: { retryable?: boolean; details?: unknown } = {}) =>
    new RpcError({ code, message: `${code} reason`, ...extra });

  it("is failed only for a definitive refusal while connected; anything else is unknown", () => {
    const denied = new RpcError({ code: "PERMISSION_DENIED", message: "Not allowed here" });
    expect(sendFailure(denied, "connected")).toEqual({ delivery: "failed", retryable: false, refused: "denied" });
    expect(sendFailure(denied, "offline").delivery).toBe("unknown");
    expect(sendFailure(denied, "reconnecting").delivery).toBe("unknown");
    expect(sendFailure(new RpcError({ code: "TIMEOUT", message: "t", retryable: true }), "connected").delivery).toBe("unknown");
    expect(sendFailure(new Error("socket closed"), "connected").delivery).toBe("unknown");
    expect(sendFailure(new RpcError({ code: "BUSY", message: "busy", retryable: true }), "connected")).toMatchObject({ retryable: true });
  });

  it("is failed and can be sent again when the client held it while the workspace was unconfirmed", () => {
    const held = new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "", retryable: true });
    expect(sendFailure(held, "connected")).toEqual({ delivery: "failed", retryable: true });
    expect(sendFailure(held, "offline")).toEqual({ delivery: "failed", retryable: true });
  });

  it("reads a send with the shared side-effect rules, the same as every other lane", () => {
    // A server that cannot run chat.send refused it before anything happened: final, and sending again cannot help.
    expect(sendFailure(rpc("METHOD_NOT_FOUND"), "connected")).toEqual({
      delivery: "failed",
      retryable: false,
      refused: "unsupported",
    });
    // A signed-out answer took nothing.
    expect(sendFailure(rpc("IDENTITY_REQUIRED"), "connected")).toMatchObject({ delivery: "failed" });
    // A rate limit the server flagged retryable did nothing, so it may be sent again after the wait.
    expect(sendFailure(rpc("RATE_LIMITED", { retryable: true }), "connected")).toEqual({
      delivery: "failed",
      retryable: true,
      refused: "rate-limited",
    });
    // Without that flag nothing says the message was not taken: reconcile it before any resend.
    expect(sendFailure(rpc("RATE_LIMITED"), "connected")).toEqual({ delivery: "unknown", retryable: true });
    expect(sendFailure(rpc("RESOURCE_EXHAUSTED"), "connected")).toEqual({ delivery: "unknown", retryable: true });
    expect(sendFailure(rpc("RESOURCE_EXHAUSTED", { retryable: true }), "connected").delivery).toBe("failed");
    // The wait a flagged rate limit asked for travels with it, so Retry can honour it.
    const slow = Object.assign(rpc("RATE_LIMITED", { retryable: true }), { retryAfterMs: 9_000 });
    expect(sendFailure(slow, "connected")).toMatchObject({ delivery: "failed", retryable: true, retryAfterMs: 9_000 });
    // So does the wait of an unflagged rate limit (all the web relay sends), or one flagged
    // not retryable: the outcome stays unknown, and neither a check nor a resend comes first.
    for (const retryable of [undefined, false]) {
      const waited = Object.assign(rpc("RATE_LIMITED", { retryable }), { retryAfterMs: 9_000 });
      expect(sendFailure(waited, "connected"), String(retryable)).toEqual({ delivery: "unknown", retryable: true, retryAfterMs: 9_000 });
    }
    // A code that cannot say the message was not taken stays unknown, whatever its kind or flag.
    for (const code of ["IDEMPOTENCY_KEY_REUSED", "AGENT_TIMEOUT", "TENANT_NOT_FOUND"]) {
      expect(sendFailure(rpc(code, { retryable: false }), "connected"), code).toEqual({ delivery: "unknown", retryable: true });
    }
    // A server failure, or a code the client does not know, may have taken it.
    expect(sendFailure(rpc("INTERNAL"), "connected").delivery).toBe("unknown");
    expect(sendFailure(rpc("INVALID_PARAMS"), "connected").delivery).toBe("unknown");
    // A "sign in again" hint on a server failure does not turn it into "not taken".
    expect(
      sendFailure(rpc("INTERNAL", { details: { remediation: { action: "reauthenticate", audience: "end_user" } } }), "connected").delivery,
    ).toBe("unknown");
  });

  it("names a refusal this client wrote by its reason, never by its English words", () => {
    const fresh = new ClientError("new-conversation-unavailable", {
      code: "METHOD_NOT_FOUND",
      message: "Starting a new conversation isn't available.",
    });
    expect(sendFailure(fresh, "connected")).toEqual({ delivery: "failed", retryable: false, clientReason: "new-conversation-unavailable" });
  });

  it("is failed, not unknown, when the web BFF refused a page older than itself, with its reason", () => {
    const outdated = new RpcError({ code: "CLIENT_OUTDATED", message: "Dewee Chat was updated. Reload to continue.", retryable: false });
    expect(sendFailure(outdated, "connected")).toEqual({
      delivery: "failed",
      retryable: false,
      refused: "outdated",
    });
  });

  it("keeps a refusal by its kind, never by the server's words", () => {
    const byCode: [string, string][] = [
      ["IDENTITY_REQUIRED", "signed-out"],
      ["PERMISSION_DENIED", "denied"],
      ["TENANT_ACCESS_REVOKED", "not-member"],
      ["NOT_FOUND", "not-found"],
      ["NOT_IMPLEMENTED", "unsupported"],
      ["CLIENT_OUTDATED", "outdated"],
      ["INVALID_REQUEST", "invalid"],
    ];
    for (const [code, refused] of byCode) {
      const failure = sendFailure(new RpcError({ code, message: "Server words, maybe internal" }), "connected");
      expect(failure, code).toMatchObject({ delivery: "failed", refused });
      expect(JSON.stringify(failure), code).not.toContain("Server words");
    }
  });
});
