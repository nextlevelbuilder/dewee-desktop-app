import { describe, expect, it } from "vitest";

/** Every source file of the app, as text. Tests are left out: they may mention the marker. */
const sources = import.meta.glob<string>(["../**/*.{ts,tsx}", "!../**/*.test.{ts,tsx}", "!../**/*.test-utils.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The only files allowed to keep an element reachable while a modal dialog is open. */
const TRUSTED = ["./device-control.tsx", "./system-states.tsx"];

describe("modal isolation escape marker", () => {
  it("is used only by the trusted stop lane and the status live region", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    const users = Object.entries(sources)
      .filter(([, text]) => text.includes("data-isolate-keep"))
      .map(([path]) => path)
      .sort();
    expect(users).toEqual(TRUSTED);
  });
});
