import { describe, expect, it } from "vitest";
import { WireShapeError } from "./errors";
import { contentText, parseAgentEvent, parseAgents, parseHistory, parseSessions, parseTime, parseWidget } from "./parse";

describe("parse boundary", () => {
  it("normalises times and keeps a missing time undefined", () => {
    expect(parseTime(1_700_000_000)).toBe(1_700_000_000_000);
    expect(parseTime(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(parseTime("2026-12-02T02:00:00Z")).toBe(Date.parse("2026-12-02T02:00:00Z"));
    expect(parseTime("nope")).toBeUndefined();
    expect(parseTime(0)).toBeUndefined();
    expect(parseHistory([{ role: "user", content: "x" }])[0]?.at).toBeUndefined();
  });

  it("reads text from string or part arrays", () => {
    expect(contentText("hi")).toBe("hi");
    expect(contentText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("ab");
    expect(contentText(42)).toBe("");
  });

  it("accepts only known agent events", () => {
    expect(parseAgentEvent({ type: "chunk", sessionKey: "k", payload: { content: "x" } })).toMatchObject({
      type: "chunk",
      sessionKey: "k",
    });
    expect(parseAgentEvent({ type: "exec.anything" })).toBeNull();
    expect(parseAgentEvent("chunk")).toBeNull();
  });

  it("maps history roles and authors, skipping system and empty frames", () => {
    const msgs = parseHistory(
      {
        messages: [
          { role: "system", content: "rules" },
          { role: "user", content: "mine", author: { id: "me-1", name: "Duy" }, timestamp: 1 },
          { role: "user", content: "theirs", author: { id: "p-2", name: "Mai" } },
          { role: "assistant", content: [{ type: "text", text: "reply" }], author: { name: "Super Agent" } },
          { role: "assistant", content: "" },
        ],
      },
      { meId: "me-1" },
    );
    expect(msgs.map((m) => [m.author.kind, m.text])).toEqual([
      ["me", "mine"],
      ["person", "theirs"],
      ["agent", "reply"],
    ]);
  });

  it("never attributes an unnamed message to me in a shared room, but does in my own session", () => {
    const frames = [{ role: "user", content: "who?" }];
    expect(parseHistory(frames, { meId: "me-1" })[0]?.author).toEqual({ kind: "person", name: "" });
    expect(parseHistory(frames, { meId: "me-1", ownSession: true })[0]?.author).toEqual({ kind: "me", name: "" });
    expect(parseHistory([{ role: "assistant", content: "x" }])[0]?.author).toEqual({ kind: "agent", name: "" });
  });

  it("keeps a named or identified author as themselves even in my own session", () => {
    const own = { meId: "me-1", ownSession: true };
    expect(parseHistory([{ role: "user", content: "x", author: { id: "other", name: "Lan" } }], own)[0]?.author).toEqual({
      kind: "person",
      name: "Lan",
    });
    expect(parseHistory([{ role: "user", content: "x", author: { id: "other" } }], own)[0]?.author.kind).toBe("person");
    expect(parseHistory([{ role: "user", content: "x", author: { name: "Lan" } }], own)[0]?.author.kind).toBe("person");
    expect(parseHistory([{ role: "user", content: "x", author: { id: "me-1", name: "Duy" } }], own)[0]?.author.kind).toBe("me");
  });

  it("throws on an envelope it cannot read instead of reporting an empty list", () => {
    for (const bad of [{}, null, { data: [] }, "messages", { messages: "nope" }]) {
      expect(() => parseHistory(bad)).toThrow(WireShapeError);
    }
    expect(() => parseAgents({ data: [] })).toThrow(WireShapeError);
    expect(() => parseSessions(null)).toThrow(WireShapeError);
    expect(parseHistory({ messages: [] })).toEqual([]);
  });

  it("degrades unknown or malformed widgets to text", () => {
    expect(parseWidget({ kind: "html", html: "<script>" })).toBeNull();
    expect(parseWidget({ kind: "task", taskId: "T-1", title: "x", steps: [{ label: "a", status: "bogus" }] })).toBeNull();
    expect(parseWidget({ kind: "approval", approvalId: "ap-1", amount: 10, currency: "VND" })).toMatchObject({
      kind: "approval",
      approvalId: "ap-1",
      currency: "VND",
    });
    expect(parseWidget({ kind: "approval" })).toBeNull();
    const [m] = parseHistory([{ role: "assistant", content: "fallback", widget: { kind: "nope" } }]);
    expect(m?.widget).toBeUndefined();
    expect(m?.text).toBe("fallback");
  });

  it("takes neither icons nor trust from mini-app message data, and needs an app id", () => {
    const w = parseWidget({
      kind: "miniapp",
      appId: "wiki",
      trust: "official",
      appName: "Wiki",
      page: "P",
      iconUrl: "https://evil.example/x.png",
    });
    expect(w).toMatchObject({ kind: "miniapp", appId: "wiki" });
    expect(w).not.toHaveProperty("iconUrl");
    expect(w).not.toHaveProperty("trust");
    expect(parseWidget({ kind: "miniapp", appName: "Wiki", page: "P" })).toBeNull();
  });

  it("reads agents and sessions without turning ids into names", () => {
    expect(parseAgents({ agents: [{ id: "a", name: "A" }, { id: "b" }, { name: "no id" }] })).toEqual([
      { id: "a", name: "A" },
      { id: "b", name: undefined },
    ]);
    expect(parseSessions([{ key: "k", label: "Room" }, { key: "k2" }, {}])).toEqual([
      { key: "k", agentId: undefined, title: "Room", updatedAt: undefined },
      { key: "k2", agentId: undefined, title: undefined, updatedAt: undefined },
    ]);
  });
});
