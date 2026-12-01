// @vitest-environment jsdom
import { createCapabilities, createPreferences, createSignedOutTransport, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import { controlEnded, controlStarted, DeviceStopBar, stopDeviceControl, useDeviceControl } from "./device-control";

const runtime: Runtime = {
  platform: "desktop",
  demo: false,
  transport: createSignedOutTransport("desktop"),
  capabilities: createCapabilities({}),
  preferences: createPreferences(memoryStorage(), "en"),
  openExternal: () => {},
};

const session = (stop: () => Promise<void>) => ({ id: "s1", agent: "Mây", device: "MacBook của Duy", detail: "Safari · 4 min left", stop });

function renderBar() {
  render(
    <RuntimeProvider runtime={runtime}>
      <DeviceStopBar />
    </RuntimeProvider>,
  );
}

// The stop shortcut on a non-Apple platform (jsdom reports an empty platform).
const pressStop = () => fireEvent.keyDown(window, { key: ">", code: "Period", ctrlKey: true, shiftKey: true });

beforeEach(() => useDeviceControl.setState({ session: null, stopping: false, outcome: null }));
afterEach(cleanup);

describe("device stop bar", () => {
  it("shows no bar when nothing runs and says so when stop is pressed", async () => {
    renderBar();
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    await act(async () => pressStop());
    expect(screen.getByText("Nothing is running, so there was nothing to stop.")).toBeTruthy();
  });

  it("shows who controls which device and stops it from the button or the shortcut", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderBar();
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("Mây is using MacBook của Duy");
    expect(bar.textContent).toContain("Safari · 4 min left");
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    expect(screen.getByText("Stopped. Mây no longer controls MacBook của Duy.")).toBeTruthy();

    await act(async () => controlStarted(session(stop)));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop now/ })));
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("keeps the bar and reports failure when the broker cannot stop", async () => {
    controlStarted(session(async () => Promise.reject(new Error("broker unreachable"))));
    renderBar();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop now/ })));
    expect(screen.getByRole("region", { name: "Device control" })).toBeTruthy();
    expect(screen.getAllByText(/stop could not be confirmed/).length).toBeGreaterThan(0);
  });

  it("ignores a shortcut another handler already used, and an ended session of another id", async () => {
    const stop = vi.fn(async () => {});
    controlStarted(session(stop));
    renderBar();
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
