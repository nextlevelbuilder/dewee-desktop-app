// @vitest-environment jsdom
import { SANDBOX_PROXY_READY, SANDBOX_RESOURCE_READY } from "@dewee/core";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDock } from "../../../shell/mini-app-dock";
import { showPanel } from "./panel-test-harness";
import type { AppViewNotice, AppViewWindowHost } from "./view-window";

afterEach(() => {
  cleanup();
  useDock.getState().setApps([]);
});

/** A view window host that records every call and lets the test send notices. */
function fakeWindowHost({ open }: { open?: () => Promise<number> } = {}) {
  const handlers = new Set<(notice: AppViewNotice) => void>();
  const posted: { generation: number; message: unknown }[] = [];
  const host = {
    open: vi.fn(open ?? (async () => 7)),
    post: vi.fn(async (generation: number, message: unknown) => {
      posted.push({ generation, message });
    }),
    focus: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    listen: vi.fn(async (handler: (notice: AppViewNotice) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
  } satisfies AppViewWindowHost;
  const notify = (notice: AppViewNotice) =>
    act(() => {
      for (const handler of handlers) handler(notice);
    });
  return { host, posted, notify, listeners: () => handlers.size };
}

describe("mini-app panel with the desktop view window", () => {
  it("opens the view in the separate window and never frames anything in this page", async () => {
    const { host, posted, notify } = fakeWindowHost();
    showPanel({ platform: "desktop", appViewWindow: host });
    expect(await screen.findByText("Opening Lịch in its own window…")).toBeTruthy();
    await vi.waitFor(() => expect(host.open).toHaveBeenCalledWith("Lịch mini-app"));
    expect(document.querySelector("iframe")).toBeNull();

    await notify({ generation: 7, kind: "ready" });
    expect(await screen.findByText("Lịch is open in its own window")).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();

    // The proxy reports ready through the window; the view goes back with a fresh session.
    await notify({ generation: 7, kind: "message", data: { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} } });
    expect(posted).toHaveLength(1);
    const first = posted[0] as { generation: number; message: { session: string; message: { method: string } } };
    expect(first.generation).toBe(7);
    expect(first.message.message.method).toBe(SANDBOX_RESOURCE_READY);
    expect(first.message.session).toHaveLength(43);
  });

  it("ignores notices for another mount and messages before the window is ready", async () => {
    const { host, posted, notify } = fakeWindowHost();
    showPanel({ platform: "desktop", appViewWindow: host });
    await vi.waitFor(() => expect(host.open).toHaveBeenCalled());
    await notify({ generation: 7, kind: "message", data: { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} } });
    await notify({ generation: 6, kind: "ready" });
    expect(posted).toHaveLength(0);
    expect(screen.getByText("Opening Lịch in its own window…")).toBeTruthy();
    await notify({ generation: 7, kind: "ready" });
    await notify({ generation: 6, kind: "message", data: { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} } });
    expect(posted).toHaveLength(0);
  });

  it("says the app stayed closed when the window fails its isolation check, and opens nothing in this page", async () => {
    const { host, notify } = fakeWindowHost();
    showPanel({ platform: "desktop", appViewWindow: host });
    await vi.waitFor(() => expect(host.open).toHaveBeenCalled());
    await notify({ generation: 7, kind: "refused", data: { reason: "isolation" } });
    expect(await screen.findByText("Couldn't open Lịch safely")).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("says the window didn't open, without claiming an isolation failure, when the host cannot open it", async () => {
    const { host } = fakeWindowHost({ open: () => Promise.reject(new Error("the previous view window did not close")) });
    showPanel({ platform: "desktop", appViewWindow: host });
    expect(await screen.findByText("Couldn't open Lịch")).toBeTruthy();
    expect(screen.queryByText("Couldn't open Lịch safely")).toBeNull();
    expect(screen.queryByText(/cut off from the network/)).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    // Try again asks the host again.
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(2));
  });

  it("shows, closes and reopens the window from the panel", async () => {
    const { host, notify } = fakeWindowHost();
    showPanel({ platform: "desktop", appViewWindow: host });
    await vi.waitFor(() => expect(host.open).toHaveBeenCalled());
    await notify({ generation: 7, kind: "ready" });
    fireEvent.click(await screen.findByRole("button", { name: "Show window" }));
    expect(host.focus).toHaveBeenCalledWith(7);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(host.close).toHaveBeenCalledWith(7);
    await notify({ generation: 7, kind: "closed" });
    expect(await screen.findByText("Lịch was closed")).toBeTruthy();
    host.open.mockResolvedValueOnce(8);
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(2));
  });

  it("stops the view and closes its window when the proxy frame navigates", async () => {
    const { host, notify } = fakeWindowHost();
    showPanel({ platform: "desktop", appViewWindow: host });
    await vi.waitFor(() => expect(host.open).toHaveBeenCalled());
    await notify({ generation: 7, kind: "ready" });
    await notify({ generation: 7, kind: "navigated" });
    expect(await screen.findByText("Lịch stopped")).toBeTruthy();
    expect(host.close).toHaveBeenCalledWith(7);
  });

  it("stops and closes the window when it is not ready within 20 s, and ignores a late ready", async () => {
    vi.useFakeTimers();
    try {
      const { host, notify } = fakeWindowHost();
      showPanel({ platform: "desktop", appViewWindow: host });
      // Not vi.waitFor: under fake timers it advances the clock while it waits.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(host.open).toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(19_999);
      });
      expect(screen.getByText("Opening Lịch in its own window…")).toBeTruthy();
      expect(host.close).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByText("Lịch stopped")).toBeTruthy();
      expect(screen.getByText("It didn't start in time, so Dewee closed it. Nothing was changed.")).toBeTruthy();
      expect(host.close).toHaveBeenCalledWith(7);
      // The window passing its check after the panel gave up changes nothing.
      await notify({ generation: 7, kind: "ready" });
      expect(screen.queryByText("Lịch is open in its own window")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not time out a window that became ready in time", async () => {
    vi.useFakeTimers();
    try {
      const { host, notify } = fakeWindowHost();
      showPanel({ platform: "desktop", appViewWindow: host });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(19_000);
      });
      expect(host.open).toHaveBeenCalled();
      await notify({ generation: 7, kind: "ready" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByText("Lịch is open in its own window")).toBeTruthy();
      expect(host.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the window and stops listening when the panel goes away", async () => {
    const { host, notify, listeners } = fakeWindowHost();
    const { unmount } = showPanel({ platform: "desktop", appViewWindow: host });
    await vi.waitFor(() => expect(host.open).toHaveBeenCalled());
    await notify({ generation: 7, kind: "ready" });
    unmount();
    expect(host.close).toHaveBeenCalledWith(7);
    expect(listeners()).toBe(0);
  });
});
