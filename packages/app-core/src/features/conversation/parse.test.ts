import { describe, expect, it } from "vitest";
import { contentText, parseAgentEvent, parseAgents, parseHistory, parseSessions, parseTime, parseWidget } from "./parse";

describe("parse boundary", () => {
  it("normalises times", () => {
    expect(parseTime(1_700_000_000, 0)).toBe(1_700_000_000_000);
    expect(parseTime(1_700_000_000_000, 0)).toBe(1_700_000_000_000);
    expect(parseTime("2026-12-02T02:00:00Z", 0)).toBe(Date.parse("2026-12-02T02:00:00Z"));
    expect(parseTime("nope", 7)).toBe(7);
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
      "me-1",
    );
    expect(msgs.map((m) => [m.author.kind, m.text])).toEqual([
      ["me", "mine"],
      ["person", "theirs"],
      ["agent", "reply"],
    ]);
  });

  it("degrades unknown or malformed widgets to text", () => {
    expect(parseWidget({ kind: "html", html: "<script>" })).toBeNull();
    expect(parseWidget({ kind: "task", taskId: "T-1", title: "x", steps: [{ label: "a", status: "bogus" }] })).toBeNull();
    expect(parseWidget({ kind: "approval", deciderId: "u1", deciderName: "Duy", action: "Send", expiresAt: 5, amount: 10 })).toMatchObject({
      kind: "approval",
      amount: 10,
    });
    const [m] = parseHistory([{ role: "assistant", content: "fallback", widget: { kind: "nope" } }]);
    expect(m?.widget).toBeUndefined();
    expect(m?.text).toBe("fallback");
  });

  it("never takes mini-app icons from message data", () => {
    const w = parseWidget({ kind: "miniapp", trust: "community", appName: "Wiki", page: "P", iconUrl: "https://evil.example/x.png" });
    expect(w).not.toHaveProperty("iconUrl");
  });

  it("reads agents and sessions in either envelope", () => {
    expect(parseAgents({ agents: [{ id: "a", name: "A" }, { name: "no id" }] })).toEqual([{ id: "a", name: "A" }]);
    expect(parseSessions([{ key: "k", label: "Room" }, {}])).toEqual([
      { key: "k", agentId: undefined, title: "Room", updatedAt: undefined },
    ]);
  });
});
