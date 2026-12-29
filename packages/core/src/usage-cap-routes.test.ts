import { describe, expect, it } from "vitest";
import { capCreateBody, capUpdateBody, serverKnowsUsageWriteScope } from "./usage-cap-routes";

describe("spend cap writes", () => {
  it("creates with a window and at least one whole limit", () => {
    expect(capCreateBody({ window: "month", max_cost_micros: 1 })).toEqual({ window: "month", max_cost_micros: 1 });
    for (const bad of [
      { window: "month" },
      { window: "year", max_tokens: 1 },
      { window: "day", max_tokens: 1.5 },
      { window: "day", max_tokens: -1 },
      { window: "day", max_tokens: 0 },
      { window: "month", max_cost_micros: 0 },
      { window: "day", max_tokens: 1, agent_id: "a" },
    ]) {
      expect(capCreateBody(bad)).toBeNull();
    }
  });

  it("changes a subset, where null clears a limit", () => {
    expect(capUpdateBody({ max_tokens: null, enabled: false })).toEqual({ max_tokens: null, enabled: false });
    for (const bad of [{}, { window: "day" }, { enabled: null }, { max_cost_micros: "1" }, { max_cost_micros: 0 }])
      expect(capUpdateBody(bad)).toBeNull();
  });

  it("asks for the scope only of a server that says it knows it", () => {
    expect(serverKnowsUsageWriteScope({ supports: { usage_write: true } })).toBe(true);
    expect(serverKnowsUsageWriteScope({ supports: {} })).toBe(false);
  });
});
