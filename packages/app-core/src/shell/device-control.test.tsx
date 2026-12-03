// @vitest-environment jsdom
import { createCapabilities, createPreferences, createSignedOutTransport, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import {
  controlEnded,
  controlStarted,
  type DeviceControlSession,
  DeviceStopLane,
  STOP_NOTE_MS,
  STOP_TIMEOUT_MS,
  stopDeviceControl,
  stopForSessionEnd,
  useDeviceControl,
} from "./device-control";
import { onMac } from "./shortcut-platform.test-utils";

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

beforeEach(() => useDeviceControl.setState({ session: null, stopping: false, redacted: false, outcome: null }));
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

  it.each([
    { name: "Windows, Linux and the web", mac: false, aria: "Control+Shift+.", label: "Ctrl+Shift+.", spoken: "Shortcut Ctrl+Shift+." },
    { name: "macOS", mac: true, aria: "Meta+Shift+.", label: "⇧⌘.", spoken: "Shortcut Shift+Command+." },
  ])("labels the Stop button's shortcut on $name", ({ mac, aria, label, spoken }) => {
    if (mac) onMac();
    controlStarted(session(async () => {}));
    renderLane();
    const button = within(screen.getByRole("region", { name: "Device control" })).getByRole("button", { name: /Stop now/ });
    expect(button.getAttribute("aria-keyshortcuts")).toBe(aria);
    expect(button.querySelector('.mono[aria-hidden="true"]')?.textContent).toBe(label);
    expect(button.querySelector(".sr")?.textContent).toBe(spoken);
  });

  it("shows who controls which device and stops it from the button or the shortcut", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderLane();
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("Mây is using MacBook của Duy");
    expect(bar.textContent).toContain("Safari · 4 min left");
    const button = within(bar).getByRole("button", { name: /Stop now/ });
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+.");
    expect(button.textContent).toContain("Ctrl+Shift+.");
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

  it("never marks a newer session unconfirmed or busy because an earlier stop failed late", async () => {
    const a = deferred();
    controlStarted(session(() => a.promise, "A"));
    const result = stopDeviceControl();
    const b = session(async () => {}, "B");
    controlStarted(b);
    a.reject(new Error("late"));
    await expect(result).resolves.toBe("unconfirmed");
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

describe("a broker that never answers", () => {
  it("reports the stop as unconfirmed after the time limit and sends it again on the next press", async () => {
    vi.useFakeTimers();
    const stop = vi.fn(() => new Promise<void>(() => {}));
    controlStarted(session(stop));
    renderLane();
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(1);
    // Inside the time limit the stop is still in flight: more presses do not pile up.
    await act(async () => pressStop());
    expect(await stopDeviceControl()).toBe("busy");
    expect(stop).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS));
    expect(useDeviceControl.getState()).toMatchObject({ stopping: false, outcome: { kind: "unconfirmed" } });
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("The stop could not be confirmed");
    const button = screen.getByRole("button", { name: /Stop now/ });
    expect(button.getAttribute("aria-disabled")).toBeNull();

    await act(async () => fireEvent.click(button));
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("ends the session when a timed-out stop is confirmed late, and reports it once", async () => {
    vi.useFakeTimers();
    const first = deferred();
    const second = deferred();
    const stop = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    controlStarted(session(stop));
    const timedOut = stopDeviceControl(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(timedOut).resolves.toBe("unconfirmed");
    const retry = stopDeviceControl(1_000);
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(useDeviceControl.getState()).toMatchObject({ session: null, stopping: false, outcome: { kind: "stopped" } });
    const seq = useDeviceControl.getState().outcome?.seq;
    second.resolve();
    await expect(retry).resolves.toBe("stopped");
    expect(useDeviceControl.getState().outcome?.seq).toBe(seq);
  });
});

describe("stopping device control when the session ends", () => {
  const detailsShown = () => ["Mây", "MacBook của Duy", "Safari · 4 min left"].filter((text) => document.body.textContent?.includes(text));

  it("stops it and confirms without naming the previous session's agent or device", async () => {
    const pending = deferred();
    const stop = vi.fn(() => pending.promise);
    controlStarted(session(stop));
    renderLane();
    await act(async () => stopForSessionEnd());
    expect(stop).toHaveBeenCalledTimes(1);
    // While the stop is in flight the bar stays, without that session's details.
    expect(screen.getByRole("region", { name: "Device control" }).textContent).toContain(
      "An agent from the previous session is still controlling this device",
    );
    expect(detailsShown()).toEqual([]);
    await act(async () => pending.resolve());
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    visibleNote("Stopped. The agent from the previous session no longer controls this device.");
    expect(detailsShown()).toEqual([]);
  });

  it("keeps a generic bar with a working Stop when the stop cannot be confirmed", async () => {
    const stop = vi.fn(async () => Promise.reject(new Error("broker unreachable")));
    controlStarted(session(stop));
    renderLane();
    await act(async () => stopForSessionEnd());
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("An agent from the previous session is still controlling this device");
    expect(bar.textContent).toContain("The stop could not be confirmed");
    expect(detailsShown()).toEqual([]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop now/ })));
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("stays quiet with nothing running, and clears a confirmation that names the previous agent", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderLane();
    await act(async () => pressStop());
    visibleNote("Stopped. Mây no longer controls MacBook của Duy.");
    await act(async () => stopForSessionEnd());
    expect(stop).toHaveBeenCalledTimes(1);
    expect(useDeviceControl.getState().outcome).toBeNull();
    expect(detailsShown()).toEqual([]);
    expect(screen.queryByText("Nothing is running, so there was nothing to stop.")).toBeNull();
  });

  it("shows a new person's own control in full", async () => {
    controlStarted(session(() => new Promise<void>(() => {}), "A"));
    stopForSessionEnd();
    controlStarted(session(async () => {}, "B"));
    renderLane();
    expect(screen.getByRole("region", { name: "Device control" }).textContent).toContain("Mây is using MacBook của Duy");
  });
});
