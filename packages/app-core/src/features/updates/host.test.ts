import { describe, expect, it } from "vitest";
import { parseUpdateView } from "./host";

describe("the host's update view", () => {
  it("takes each phase the host sends", () => {
    expect(parseUpdateView({ currentVersion: "1.2.0", phase: "idle" })).toEqual({ currentVersion: "1.2.0", phase: "idle" });
    expect(parseUpdateView({ currentVersion: "1.2.0-rc.1", phase: "ready", version: "1.2.0" })).toEqual({
      currentVersion: "1.2.0-rc.1",
      phase: "ready",
      version: "1.2.0",
    });
    expect(parseUpdateView({ currentVersion: "1.2.0", phase: "failed", reason: "download" })).toMatchObject({ reason: "download" });
    expect(parseUpdateView({ currentVersion: "1.2.0", phase: "unavailable", reason: "not-configured" })).toMatchObject({
      reason: "not-configured",
    });
  });

  it("refuses anything it does not know", () => {
    for (const raw of [
      null,
      "ready",
      { phase: "idle" },
      { currentVersion: "1.2", phase: "idle" },
      { currentVersion: "1.2.0", phase: "installing" },
      { currentVersion: "1.2.0", phase: "ready" },
      { currentVersion: "1.2.0", phase: "ready", version: "<b>1.3</b>" },
      { currentVersion: "1.2.0", phase: "failed", reason: "boom" },
      { currentVersion: "1.2.0", phase: "unavailable", reason: "later" },
    ]) {
      expect(parseUpdateView(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});
