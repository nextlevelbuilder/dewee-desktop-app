// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime } from "./features/start/test-runtime.test-utils";
import { RuntimeProvider } from "./runtime";

/** A `matchMedia` whose dark-scheme answer can change, as when the system switches theme. */
function systemScheme(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  };
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => query),
  );
  return (next: boolean) => {
    query.matches = next;
    for (const cb of listeners) cb();
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("preferences on the document root", () => {
  it("resolves System against prefers-color-scheme, and follows it when the system switches", () => {
    const switchTo = systemScheme(true);
    const { runtime } = createTestRuntime({ demo: true });
    runtime.preferences.getState().setTheme("system");
    render(<RuntimeProvider runtime={runtime}>{null}</RuntimeProvider>);
    expect(document.documentElement.dataset.theme).toBe("dark");
    act(() => switchTo(false));
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("keeps the root current as the preferences change", () => {
    systemScheme(false);
    const { runtime } = createTestRuntime({ demo: true });
    render(<RuntimeProvider runtime={runtime}>{null}</RuntimeProvider>);
    act(() => {
      const p = runtime.preferences.getState();
      p.setTheme("dark");
      p.setDensity("compact");
      p.setLocale("vi");
      p.setOrnaments(false);
      p.setReduceMotion(true);
    });
    const root = document.documentElement;
    expect({ ...root.dataset, lang: root.lang }).toEqual({
      theme: "dark",
      density: "compact",
      ornaments: "off",
      motion: "reduce",
      lang: "vi",
    });
  });
});
