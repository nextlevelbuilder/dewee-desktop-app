import { describe, expect, it } from "vitest";
import { conversationTitle, type TitleCopy } from "./conversation-title";

const copy: TitleCopy = {
  withAgent: (agent, when) => `${agent} · ${when}`,
  agentOnly: (agent) => `Chat with ${agent}`,
  fresh: "New conversation",
};
const now = new Date(2026, 11, 10, 12, 0);

describe("conversationTitle", () => {
  it("uses the Gateway's title, whitespace tidied", () => {
    expect(conversationTitle({ title: "  Plan   the launch \n", agentName: "Dev", updatedAt: now.getTime() }, copy, "en", now)).toBe(
      "Plan the launch",
    );
  });

  it("names an untitled conversation by agent and time today", () => {
    const at = new Date(2026, 11, 10, 8, 38).getTime();
    const out = conversationTitle({ agentName: "Super Agent", updatedAt: at }, copy, "en", now);
    expect(out.startsWith("Super Agent · ")).toBe(true);
    expect(out).toMatch(/8:38|08:38/);
  });

  it("uses the date, not a time, for an older conversation", () => {
    const at = new Date(2026, 10, 25, 7, 39).getTime();
    const out = conversationTitle({ title: "   ", agentName: "Dev", updatedAt: at }, copy, "vi", now);
    expect(out.startsWith("Dev · ")).toBe(true);
    expect(out).not.toMatch(/7:39|07:39/);
  });

  it("falls back to the agent alone, then to a new conversation", () => {
    expect(conversationTitle({ agentName: "Dev" }, copy, "en", now)).toBe("Chat with Dev");
    expect(conversationTitle({ agentName: "Dev", updatedAt: Number.NaN }, copy, "en", now)).toBe("Chat with Dev");
    expect(conversationTitle({}, copy, "en", now)).toBe("New conversation");
    expect(conversationTitle({ agentName: "  " }, copy, "en", now)).toBe("New conversation");
  });

  it("never reads as untitled", () => {
    for (const s of [{}, { title: "" }, { agentName: "A" }, { agentName: "A", updatedAt: now.getTime() }]) {
      expect(conversationTitle(s, copy, "en", now).toLowerCase()).not.toContain("untitled");
    }
  });
});
