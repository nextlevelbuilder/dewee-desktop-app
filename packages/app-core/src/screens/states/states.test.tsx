// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime.test-utils";
import StatesScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("system states catalog", () => {
  it("shows no sample content outside the demo runtime", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <StatesScreen />, "/design/states");
    expect(screen.getByText("This reference is available in preview builds")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(screen.queryByText(/Undo ·/)).toBeNull();
  });

  it("labels sample content and closes the undo window after five seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <StatesScreen />, "/design/states");
    expect(screen.getByText("DEMO DATA")).toBeTruthy();
    expect(await screen.findByText(/Undo · [45]s/)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5500);
    });
    expect(screen.queryByText(/Undo ·/)).toBeNull();
    expect(screen.getByText("Trying to reconnect…")).toBeTruthy();
  });

  it("undo changes the toast without moving focus", async () => {
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <StatesScreen />, "/design/states");
    const before = document.activeElement;
    const undo = await screen.findByText(/Undo ·/);
    fireEvent.click(undo);
    expect(screen.getByText("Undone. The quote was not sent.")).toBeTruthy();
    expect(document.activeElement).toBe(before);
  });
});
