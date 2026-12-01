import { type Availability, type CapabilityMap, createCapabilities, DEMO_CAPABILITIES } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { COMPACT_ITEMS, featureFor, navEntries, RAIL_ITEMS } from "./nav";

const labels = (map: CapabilityMap, fallback: Availability = "gated", items = RAIL_ITEMS) => {
  const caps = createCapabilities(map, fallback);
  return navEntries(items, (f) => caps.get(f)).map((e) => (e.off ? `${e.label}:off` : e.label));
};

describe("featureFor", () => {
  it("maps navigation targets to route features, including optional params", () => {
    expect(featureFor("/chat")).toBe("chat");
    expect(featureFor("/agents")).toBe("agents");
    expect(featureFor("/apps")).toBe("apps");
    expect(featureFor("/devices")).toBe("devices");
    expect(featureFor("/search")).toBe("search");
    expect(featureFor("/")).toBeUndefined();
  });
});

describe("navEntries", () => {
  it("shows every rail item in demo, with privileged surfaces marked off", () => {
    expect(labels(DEMO_CAPABILITIES)).toEqual([
      "home",
      "chat",
      "inbox",
      "tasks",
      "agents",
      "knowledge",
      "workbench:off",
      "apps",
      "devices:off",
    ]);
  });

  it("hides gated features and keeps featureless items", () => {
    expect(labels({})).toEqual(["home"]);
    expect(labels({ chat: "live", inbox: "live", apps: "gated", workbench: "dark" })).toEqual(["home", "chat", "inbox", "workbench:off"]);
  });

  it("keeps the compact bar to Home, Chat, Inbox, Mini-apps and Search", () => {
    expect(COMPACT_ITEMS.map((i) => i.label)).toEqual(["home", "chat", "inbox", "miniApps", "searchNav"]);
    expect(labels({ chat: "live", search: "gated", apps: "live" }, "gated", COMPACT_ITEMS)).toEqual(["home", "chat", "miniApps"]);
  });
});
