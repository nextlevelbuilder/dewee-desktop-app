// @vitest-environment jsdom
import { createCapabilities, createPreferences, createSignedOutTransport, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import {
  controlEnded,
  controlStarted,
  type DeviceControlSession,
  DeviceStopLane,
  STOP_NOTE_MS,
  stopDeviceControl,
  useDeviceControl,
} from "./device-control";

const runtime: Runtime = {
  platform: "desktop",
  demo: false,
  transport: createSignedOutTransport("desktop"),
  capabilities: createCapabilities({}),
  preferences: createPreferences(memoryStorage(), "en"),
  openExternal: () => {},
};

const session = (stop: () => Promise<void>, id = "s1"): DeviceControlSession => ({
  id,
  agent: "Mây",
  device: "MacBook của Duy",
  detail: "Safari · 4 min left",
  stop,
});

function renderLane() {
  render(
    <RuntimeProvider runtime={runtime}>
      <DeviceStopLane />
    </RuntimeProvider>,
  );
}

function deferred() {
  let resolve: () => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// The stop shortcut on a non-Apple platform (jsdom reports an empty platform).
const pressStop = () => fireEvent.keyDown(window, { key: ">", code: "Period", ctrlKey: true, shiftKey: true });

/** The visible stop confirmation: present, and not inside a visually hidden region. */
function visibleNote(text: string): HTMLElement {
  const el = screen.getByText(text);
  expect(el.closest(".sr")).toBeNull();
  expect(el.closest(".stop-note")).not.toBeNull();
  return el;
}

beforeEach(() => useDeviceControl.setState({ session: null, stopping: false, outcome: null }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("device stop lane", () => {
  it("shows no bar when nothing runs and visibly says so when stop is pressed", async () => {
    renderLane();
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    await act(async () => pressStop());
    visibleNote("Nothing is running, so there was nothing to stop.");
  });

  it("announces a repeated stop again and hides the note after a while", async () => {
    vi.useFakeTimers();
    renderLane();
    act(() => pressStop());
    const first = visibleNote("Nothing is running, so there was nothing to stop.");
    act(() => pressStop());
    const second = visibleNote("Nothing is running, so there was nothing to stop.");
    // A new node in the live region is what makes screen readers speak it again.
    expect(second).not.toBe(first);
    act(() => vi.advanceTimersByTime(STOP_NOTE_MS));
    expect(screen.queryByText("Nothing is running, so there was nothing to stop.")).toBeNull();
  });

  it("shows who controls which device and stops it from the button or the shortcut", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderLane();
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("Mây is using MacBook của Duy");
    expect(bar.textContent).toContain("Safari · 4 min left");
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    visibleNote("Stopped. Mây no longer controls MacBook của Duy.");

    await act(async () => controlStarted(session(stop)));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop now/ })));
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("keeps the pressed button focused and busy while stopping, and ignores more presses", async () => {
    const pending = deferred();
    const stop = vi.fn(() => pending.promise);
    controlStarted(session(stop));
    renderLane();
    const button = screen.getByRole("button", { name: /Stop now/ });
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toContain("Stopping…");
    await act(async () => fireEvent.click(button));
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve());
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
  });

  it("publishes where the bar ends while it is shown, so dialogs open below it", async () => {
    renderLane();
    const bottom = () => document.documentElement.style.getPropertyValue("--stop-bar-bottom");
    expect(bottom()).toBe("");
    await act(async () => controlStarted(session(async () => {})));
    expect(bottom()).toMatch(/^\d+px$/);
    await act(async () => controlEnded("s1"));
    expect(bottom()).toBe("");
  });

  it("keeps the bar and reports failure when the broker cannot stop", async () => {
    controlStarted(session(async () => Promise.reject(new Error("broker unreachable"))));
    renderLane();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop now/ })));
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("The stop could not be confirmed");
    expect(screen.getByRole("button", { name: /Stop now/ }).getAttribute("aria-disabled")).toBeNull();
  });

  it("never clears a newer session when an earlier stop finishes late", async () => {
    const a = deferred();
    controlStarted(session(() => a.promise, "A"));
    const result = stopDeviceControl();
    controlEnded("A");
    const b = session(async () => {}, "B");
    controlStarted(b);
    a.resolve();
    await expect(result).resolves.toBe("stopped");
    expect(useDeviceControl.getState()).toMatchObject({ session: b, stopping: false, outcome: null });
  });

  it("never marks a newer session failed or busy because an earlier stop failed late", async () => {
    const a = deferred();
    controlStarted(session(() => a.promise, "A"));
    const result = stopDeviceControl();
    const b = session(async () => {}, "B");
    controlStarted(b);
    a.reject(new Error("late"));
    await expect(result).resolves.toBe("failed");
    expect(useDeviceControl.getState()).toMatchObject({ session: b, stopping: false, outcome: null });
  });

  it("confirms a stop whose session ended while the broker answered", async () => {
    const a = deferred();
    controlStarted(session(() => a.promise, "A"));
    const result = stopDeviceControl();
    controlEnded("A");
    a.resolve();
    await result;
    expect(useDeviceControl.getState().outcome?.kind).toBe("stopped");
  });

  it("ignores a shortcut another handler already used, and an ended session of another id", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderLane();
    const e = new KeyboardEvent("keydown", { key: ">", code: "Period", ctrlKey: true, shiftKey: true, cancelable: true });
    e.preventDefault();
    await act(async () => window.dispatchEvent(e));
    expect(stop).not.toHaveBeenCalled();
    controlEnded("other");
    expect(useDeviceControl.getState().session?.id).toBe("s1");
    controlEnded("s1");
    expect(useDeviceControl.getState().session).toBeNull();
    expect(await stopDeviceControl()).toBe("nothing");
  });
});
