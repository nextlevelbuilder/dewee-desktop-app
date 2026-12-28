import { createFixtureTransport, RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { isAutoRetried, isReadMethod } from "../../shell/app-status";
import { PolicyChanged, readFeed } from "./feed";
import { messagesPage, roomErrorCode, syncPage } from "./wire";

const room = {
  id: "group",
  kind: "room",
  name: "Launch",
  role: "owner",
  version: 1,
  status: "active",
  policy_epoch: 1,
  last_public_seq: 2,
  last_read_public_seq: 1,
  new_member_history: "last_20",
  returning_member_history: "none",
};
const message = {
  id: "m2",
  room_id: "group",
  body_md: "Question",
  sender_kind: "human",
  sender_user_id: "a",
  visibility: "public",
  public_seq: 2,
  created_at: "2026-12-28T02:00:00Z",
};
const snapshot = { messages: [message], policy_epoch: 1, snapshot_cursor: "newest", next_cursor: "older", last_public_seq: 2 };
const details = { room, members: [{ user_id: "a", role: "owner" }], agents: [] };
const agent = {
  ...message,
  id: "m3",
  sender_kind: "agent",
  sender_user_id: undefined,
  sender_agent_key: "writer",
  body_md: "Status",
  phase: "running",
  public_seq: 3,
};
const event = { event_id: "e1", type: "collab.message.created", message: agent };
const events = { events: [event], policy_epoch: 1, next_cursor: "newer", has_more: false };
const signal = new AbortController().signal;

describe("room history and durable sync", () => {
  it("preserves the sync cursor while paging and de-duplicates replayed deliveries", async () => {
    const sync = vi.fn((_params: unknown) => ({ ...events, events: [event, event] }));
    const transport = createFixtureTransport({
      "collab.get": () => details,
      "collab.messages": (params) =>
        (params as { cursor?: string }).cursor
          ? { ...snapshot, messages: [{ ...message, id: "m1", public_seq: 1 }], snapshot_cursor: "too-new", next_cursor: undefined }
          : snapshot,
      "collab.sync": sync,
    });
    const opened = await readFeed(transport, "group", signal);
    const older = await readFeed(transport, "group", signal, opened.feed, true);
    const later = await readFeed(transport, "group", signal, older.feed);
    expect(later.feed.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(later.feed.latest).toBe(3);
    expect(sync.mock.calls[0]?.[0]).toEqual({ room_id: "group", cursor: "newest" });
  });
  it("never merges an older page or event taken under another policy epoch", async () => {
    let reads = 0;
    const transport = createFixtureTransport({
      "collab.get": () => details,
      "collab.messages": () => ({ ...snapshot, policy_epoch: ++reads }),
      "collab.sync": () => ({ ...events, policy_epoch: 2 }),
    });
    const opened = await readFeed(transport, "group", signal);
    await expect(readFeed(transport, "group", signal, opened.feed, true)).rejects.toThrow(PolicyChanged);
    await expect(readFeed(transport, "group", signal, opened.feed)).rejects.toThrow(PolicyChanged);
  });
  it("rejects mixed-room and unreadable envelopes instead of reporting an empty list", () => {
    expect(() => messagesPage(snapshot, "foreign")).toThrow();
    expect(() => syncPage({ ...events, events: [{ ...event, message: null }] }, "group")).toThrow();
    expect(() => messagesPage({ ...snapshot, messages: [{ ...message, visibility: "cross_room" }] }, "group")).toThrow();
  });
  it("merges removed messages by ID without retaining agent actions or the original content", async () => {
    const output = { ...agent, visibility: "addressed_private", task_id: "task", trace_id: "trace", approval_id: "case" };
    const removed = { ...output, body_md: "" };
    const transport = createFixtureTransport({
      "collab.get": () => details,
      "collab.messages": () => ({ ...snapshot, messages: [output, message] }),
      "collab.sync": () => ({ ...events, events: [{ ...event, message: removed }] }),
    });
    const opened = await readFeed(transport, "group", signal);
    const updated = await readFeed(transport, "group", signal, opened.feed);
    const history = messagesPage({ ...snapshot, messages: [removed, message] }, "group");
    expect(updated.feed.messages).toEqual(history.messages);
    expect(updated.feed.messages.map((m) => m.body)).toEqual(["Question", ""]);
    expect(updated.feed.messages[1]).toMatchObject({
      removed: true,
      canReply: false,
      phase: undefined,
      task: undefined,
      trace: undefined,
      approval: undefined,
    });
    expect(messagesPage({ ...snapshot, messages: [{ ...message, body_md: "" }] }, "group").messages[0]).toMatchObject({
      removed: true,
      canReply: false,
      seq: 2,
    });
  });

  it("rejects missing and invalid bodies without interpreting them as removals", () => {
    const { body_md: _, ...withoutBody } = message;
    for (const invalid of [withoutBody, ...[null, false, 0, "  "].map((body_md) => ({ ...message, body_md }))]) {
      expect(() => messagesPage({ ...snapshot, messages: [invalid] }, "group")).toThrow();
      expect(() => syncPage({ ...events, events: [{ ...event, message: invalid }] }, "group")).toThrow();
    }
  });

  it("only exposes approval references on addressed agent output", () => {
    const output = { ...agent, approval_id: "approval" };
    const result = messagesPage(
      { ...snapshot, messages: [output, { ...output, id: "private", visibility: "addressed_private" }] },
      "group",
    );
    expect(result.messages[0]?.approval).toBe("approval");
    expect(result.messages[0]?.seq).toBeUndefined();
    expect(result.messages[1]?.approval).toBeUndefined();
  });
  it.each(["relay_code", "relayCode"])("reads specific relay failures from %s", (key) => {
    for (const code of ["cursor_expired", "idempotency_conflict", "forbidden"]) {
      expect(roomErrorCode(new RpcError({ code: "UNAVAILABLE", message: "", details: { [key]: code } }))).toBe(code);
    }
  });
  it("never automatically replays room writes after a lost response", () => {
    for (const method of [
      "collab.send",
      "collab.create",
      "collab.accept",
      "collab.dm",
      "collab.read",
      "collab.add_member",
      "collab.remove_agent",
    ] as const) {
      expect(isAutoRetried(method)).toBe(false);
      expect(isReadMethod(method)).toBe(false);
    }
    expect(isReadMethod("collab.sync")).toBe(true);
  });
});
