import { describe, expect, it } from "vitest";
import { createCapabilities, DEMO_CAPABILITIES } from "./capabilities";
import { createFixtureTransport } from "./fixture-transport";
import { defineMessages, format, translate } from "./i18n";
import { createPreferences, detectLocale, memoryStorage, resolveTheme } from "./preferences";
import { isClientMethod } from "./protocol";

describe("protocol allowlist", () => {
  it("refuses credential-bearing and unknown methods", () => {
    expect(isClientMethod("chat.send")).toBe(true);
    expect(isClientMethod("connect")).toBe(false);
    expect(isClientMethod("config.set")).toBe(false);
  });
});

describe("i18n", () => {
  const m = defineMessages({ en: { hi: "Hello, {name}" }, vi: { hi: "Chào {name}" } });
  it("translates with variables and keeps unknown placeholders", () => {
    expect(translate(m, "vi", "hi", { name: "Duy" })).toBe("Chào Duy");
    expect(format("{a} {b}", { a: 1 })).toBe("1 {b}");
  });
  it("detects Vietnamese browser locales", () => {
    expect(detectLocale(["vi-VN", "en"])).toBe("vi");
    expect(detectLocale(["en-US"])).toBe("en");
  });
});

describe("preferences", () => {
  it("persists and restores, ignoring corrupt values", () => {
    const s = memoryStorage();
    const a = createPreferences(s, "en");
    a.getState().setTheme("dark");
    a.getState().setLocale("vi");
    const b = createPreferences(s, "en");
    expect(b.getState().theme).toBe("dark");
    expect(b.getState().locale).toBe("vi");
    s.set("dewee.prefs.v1", "{bad json");
    expect(createPreferences(s, "en").getState().theme).toBe("system");
  });
  it("defaults, persists and validates density, ornaments and reduced motion", () => {
    const s = memoryStorage();
    const a = createPreferences(s, "en");
    expect(a.getState()).toMatchObject({ density: "comfortable", ornaments: true, reduceMotion: false });
    a.getState().setDensity("compact");
    a.getState().setOrnaments(false);
    a.getState().setReduceMotion(true);
    expect(createPreferences(s, "en").getState()).toMatchObject({ density: "compact", ornaments: false, reduceMotion: true });
    s.set("dewee.prefs.v1", JSON.stringify({ density: "tiny", ornaments: "no", reduceMotion: 1 }));
    expect(createPreferences(s, "en").getState()).toMatchObject({ density: "comfortable", ornaments: true, reduceMotion: false });
    s.set("dewee.prefs.v1", "null");
    expect(createPreferences(s, "vi").getState().locale).toBe("vi");
  });
  it("keeps working in memory when storage throws", () => {
    const broken = {
      get: () => null,
      set: () => {
        throw new Error("quota");
      },
    };
    const p = createPreferences(broken, "en");
    p.getState().setDensity("compact");
    expect(p.getState().density).toBe("compact");
  });
  it("resolves system theme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
});

describe("capabilities", () => {
  it("keeps privileged surfaces dark in demo mode and defaults to gated", () => {
    const c = createCapabilities(DEMO_CAPABILITIES);
    expect(c.get("computer-use")).toBe("dark");
    expect(createCapabilities({}).get("chat")).toBe("gated");
  });
});

describe("fixture transport", () => {
  it("serves handlers, emits events and refuses after dispose", async () => {
    const t = createFixtureTransport({
      "agents.list": (_p, emit) => {
        emit("agent", { type: "chunk" });
        return { agents: [] };
      },
    });
    const seen: unknown[] = [];
    t.subscribe("agent", (p) => seen.push(p));
    await expect(t.request("agents.list")).resolves.toEqual({ agents: [] });
    expect(seen).toHaveLength(1);
    await expect(t.request("chat.send")).rejects.toThrow(/not available/);
    t.dispose();
    await expect(t.request("agents.list")).rejects.toThrow(/disposed/);
  });
});
