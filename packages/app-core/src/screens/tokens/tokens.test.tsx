// @vitest-environment jsdom
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime.test-utils";
import TokensScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty("--paper");
});

describe("brand and tokens reference", () => {
  it("shows live token values and follows the document theme", async () => {
    document.documentElement.style.setProperty("--paper", "oklch(0.986 0.005 290)");
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <TokensScreen />, "/design/tokens");
    expect(screen.getByText("oklch(0.986 0.005 290)")).toBeTruthy();
    expect(screen.getByText("iris")).toBeTruthy();
    expect(screen.getByText("1.234.567 ₫", { exact: false })).toBeTruthy();
    expect(screen.getByText("Showing the Paper theme. Switch it in Settings.")).toBeTruthy();
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
    });
    expect(screen.getByText("Showing the Lamplight theme. Switch it in Settings.")).toBeTruthy();
  });
});
