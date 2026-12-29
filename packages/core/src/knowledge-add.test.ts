import { describe, expect, it } from "vitest";
import { knowledgeAddBody, serverKnowsKnowledgeWriteScope } from "./knowledge-add";

const good = { agent_id: "support", title: "Refunds", content: "# Refunds\n\tok", scope: "personal" };

describe("adding a knowledge document", () => {
  it("takes exactly the four fields within the server's bounds", () => {
    expect(knowledgeAddBody(good)).toEqual(good);
    for (const bad of [
      null,
      { ...good, path: "x.md" },
      { ...good, scope: "private" },
      { ...good, title: "  " },
      { ...good, title: "x".repeat(201) },
      { ...good, content: "x".repeat(100_001) },
      { ...good, content: "a\u0000b" },
      { ...good, agent_id: "../a" },
    ]) {
      expect(knowledgeAddBody(bad)).toBeNull();
    }
  });

  it("asks for the scope only of a server that says it knows it", () => {
    expect(serverKnowsKnowledgeWriteScope({ supports: { knowledge_write: true } })).toBe(true);
    for (const meta of [null, {}, { supports: {} }, { supports: { knowledge_write: "true" } }]) {
      expect(serverKnowsKnowledgeWriteScope(meta)).toBe(false);
    }
  });
});
