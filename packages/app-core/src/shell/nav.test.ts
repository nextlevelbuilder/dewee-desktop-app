import { type Availability, type CapabilityMap, createCapabilities, DEMO_CAPABILITIES, type GateReason } from "@dewee/core";
import { describe, expect, it } from "vitest";
import {
  activeNavTarget,
  COMPACT_ITEMS,
  featureFor,
  navEntries,
  RAIL_ITEMS,
  SETTINGS_ITEM,
  SETTINGS_SECTIONS,
  shellThemeFor,
  showsDock,
} from "./nav";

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

  it("keeps a feature this sign-in does not cover, marked to sign in again, and drops other gated reasons", () => {
    const work = (reason: GateReason | undefined, state: Availability = "gated") =>
      navEntries(
        RAIL_ITEMS,
        (f) => (f === "inbox" || f === "tasks" ? state : f === "chat" ? "live" : "gated"),
        (f) => (f === "inbox" || f === "tasks" ? reason : undefined),
      ).map((e) => (e.signInAgain ? `${e.label}:sign-in` : e.label));
    expect(work("scope-required")).toEqual(["home", "chat", "inbox:sign-in", "tasks:sign-in"]);
    expect(work("unsupported")).toEqual(["home", "chat"]);
    expect(work("forbidden")).toEqual(["home", "chat"]);
    expect(work(undefined, "live")).toEqual(["home", "chat", "inbox", "tasks"]);
  });

  it("keeps the compact bar to Home, Chat, Inbox, Mini-apps and Search", () => {
    expect(COMPACT_ITEMS.map((i) => i.label)).toEqual(["home", "chat", "inbox", "miniApps", "searchNav"]);
    expect(labels({ chat: "live", search: "gated", apps: "live" }, "gated", COMPACT_ITEMS)).toEqual(["home", "chat", "miniApps"]);
  });
});

describe("activeNavTarget", () => {
  const rail = [...RAIL_ITEMS, SETTINGS_ITEM];
  it("prefers the longest direct match and keeps Home exact", () => {
    expect(activeNavTarget(rail, "/")).toBe("/");
    expect(activeNavTarget(rail, "/chat/r1")).toBe("/chat");
    expect(activeNavTarget(rail, "/devices/modes")).toBe("/devices");
    expect(activeNavTarget(rail, "/workbench/chat")).toBe("/workbench");
    expect(activeNavTarget(rail, "/chatter")).toBeUndefined();
  });

  it("lights the section item for pages drawn under it", () => {
    expect(activeNavTarget(rail, "/members")).toBe("/settings");
    expect(activeNavTarget(rail, "/partners/invite")).toBe("/settings");
    expect(activeNavTarget(rail, "/usage")).toBe("/settings");
    expect(activeNavTarget(rail, "/audit")).toBe("/settings");
    expect(activeNavTarget(rail, "/dm/p1")).toBe("/chat");
    expect(activeNavTarget(rail, "/rooms/new")).toBe("/chat");
    expect(activeNavTarget(rail, "/shared/r2")).toBe("/chat");
    expect(activeNavTarget(rail, "/review/run-1")).toBe("/tasks");
    expect(activeNavTarget(rail, "/plugins")).toBe("/apps");
    expect(activeNavTarget(rail, "/design/states")).toBeUndefined();
  });

  it("prefers the bottom bar's own Search item over the Chat section", () => {
    expect(activeNavTarget(COMPACT_ITEMS, "/search")).toBe("/search");
    expect(activeNavTarget(RAIL_ITEMS, "/search")).toBe("/chat");
  });
});

describe("showsDock", () => {
  it("keeps the dock on boards drawn with it and drops it elsewhere", () => {
    expect(showsDock("home")).toBe(true);
    expect(showsDock("chat")).toBe(true);
    expect(showsDock("widgets")).toBe(true);
    expect(showsDock(undefined)).toBe(true);
    for (const screen of ["settings", "members", "usage", "audit", "partner-invite", "states", "workbench", "devices"] as const) {
      expect(showsDock(screen)).toBe(false);
    }
  });

  it("links every settings section to a real route", () => {
    for (const section of SETTINGS_SECTIONS) expect(featureFor(section.to) !== undefined || section.to === "/settings").toBe(true);
  });
});

describe("shellThemeFor", () => {
  it("forces dark only on the Workbench boards", () => {
    for (const workbench of ["dark", "demo"] as const) expect(shellThemeFor("workbench", workbench)).toBe("dark");
    expect(shellThemeFor("workbench-chat", "dark")).toBe("dark");
    expect(shellThemeFor("diff-review", "dark")).toBeUndefined();
    expect(shellThemeFor("chat", "dark")).toBeUndefined();
    expect(shellThemeFor(undefined, "dark")).toBeUndefined();
  });

  it("follows the person's theme where the Workbench lists real DevBoxes or is unavailable", () => {
    for (const workbench of ["live", "gated"] as const) expect(shellThemeFor("workbench", workbench)).toBeUndefined();
  });
});
