import { afterEach, describe, expect, it, vi } from "vitest";
import main from "./main.tsx?raw";
import { createUnsentReporter, onCloseRequested } from "./window-close";

type CloseHandler = (event: { preventDefault(): void }) => Promise<void>;

const tauri = vi.hoisted(() => ({
  handler: null as CloseHandler | null,
  listen: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: tauri.listen }),
}));

/** The window asks to close; resolves whether the close was held. */
async function closeWindow(): Promise<boolean> {
  const preventDefault = vi.fn();
  await tauri.handler?.({ preventDefault });
  return preventDefault.mock.calls.length > 0;
}

function listening() {
  tauri.listen.mockImplementation(async (handler: CloseHandler) => {
    tauri.handler = handler;
    return tauri.unlisten;
  });
}

afterEach(() => {
  tauri.handler = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("desktop window close", () => {
  it("closes when the app confirms, and holds the window open when it does not", async () => {
    listening();
    let answer = true;
    const stop = onCloseRequested(async () => answer);
    await vi.waitFor(() => expect(tauri.handler).not.toBeNull());
    expect(await closeWindow()).toBe(false);
    answer = false;
    expect(await closeWindow()).toBe(true);
    stop();
    expect(tauri.unlisten).toHaveBeenCalledTimes(1);
  });

  it("keeps the window open when the question itself fails", async () => {
    listening();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    onCloseRequested(async () => {
      throw new Error("dialog failed");
    });
    await vi.waitFor(() => expect(tauri.handler).not.toBeNull());
    expect(await closeWindow()).toBe(true);
    expect(error).toHaveBeenCalled();
  });

  it("stops listening once registration finishes when stopped before it did", async () => {
    let finish: (stop: () => void) => void = () => {};
    tauri.listen.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          finish = resolve;
        }),
    );
    const stop = onCloseRequested(async () => true);
    stop();
    finish(tauri.unlisten);
    await vi.waitFor(() => expect(tauri.unlisten).toHaveBeenCalledTimes(1));
  });

  it("reports a listener that could not be registered, and the window closes as without a guard", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    tauri.listen.mockImplementation(async () => {
      throw new Error("not allowed");
    });
    const stop = onCloseRequested(async () => false);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("Could not guard the window close", expect.any(Error)));
    expect(() => stop()).not.toThrow();
  });
});

describe("unsent work reported to the native host", () => {
  it("numbers each report from the page's start, so numbers grow across page loads", async () => {
    const invoke = vi.fn(async () => undefined);
    // A page that started at this time (ms since the epoch, as performance.timeOrigin).
    const report = createUnsentReporter(invoke, 1_780_000_000_000.25);
    report("Dewee has 1 draft that would be lost.");
    report(null);
    expect(invoke.mock.calls).toEqual([
      ["report_unsent", { seq: 1_780_000_000_000_251, reason: "Dewee has 1 draft that would be lost." }],
      ["report_unsent", { seq: 1_780_000_000_000_252, reason: null }],
    ]);
    // The next page starts later, so its first report outnumbers every report of this one.
    const next = vi.fn(async () => undefined);
    createUnsentReporter(next, 1_780_000_000_001)(null);
    expect(next).toHaveBeenCalledWith("report_unsent", { seq: 1_780_000_000_001_001, reason: null });
    expect(Number.isSafeInteger(1_780_000_000_001_001)).toBe(true);
  });

  it("numbers from this page's start by default", () => {
    const invoke = vi.fn(async () => undefined);
    createUnsentReporter(invoke)(null);
    expect(invoke).toHaveBeenCalledWith("report_unsent", { seq: Math.floor(performance.timeOrigin * 1000) + 1, reason: null });
  });

  it("logs a report the host refused, and keeps numbering", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = vi.fn().mockRejectedValueOnce("denied").mockResolvedValue(undefined);
    const report = createUnsentReporter(invoke, 1000);
    report(null);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("Could not tell the host about unsent work", "denied"));
    report(null);
    expect(invoke).toHaveBeenLastCalledWith("report_unsent", { seq: 1_000_002, reason: null });
  });

  it("is the desktop runtime's reportUnsent", () => {
    expect(main).toContain("reportUnsent: createUnsentReporter(hostBridge.invoke),");
  });
});
