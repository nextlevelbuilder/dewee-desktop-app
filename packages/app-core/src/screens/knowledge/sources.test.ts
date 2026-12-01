import { describe, expect, it } from "vitest";
import { demoKnowledgeSources } from "../../features/agents/demo-samples";
import { filterSources, parseSourceFilter } from "./sources";

describe("knowledge source filters", () => {
  it("reads known filters and falls back to all sources", () => {
    expect(parseSourceFilter("catalog")).toBe("catalog");
    expect(parseSourceFilter("room-files")).toBe("room-files");
    expect(parseSourceFilter("../etc")).toBe("all");
    expect(parseSourceFilter(null)).toBe("all");
  });

  it("filters by kind and returns a copy for all", () => {
    const all = filterSources(demoKnowledgeSources, "all");
    expect(all).toHaveLength(demoKnowledgeSources.length);
    expect(all).not.toBe(demoKnowledgeSources);
    expect(filterSources(demoKnowledgeSources, "catalog").map((s) => s.id)).toEqual(["bang-gia", "ban-chay"]);
    expect(filterSources(demoKnowledgeSources, "private").every((s) => s.visibleTo.kind === "only-you")).toBe(true);
  });
});
