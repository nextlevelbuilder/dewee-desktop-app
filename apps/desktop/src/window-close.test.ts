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
  it("opens the page with the host, then numbers each report under its id", async () => {
    const invoke = vi.fn(async (command: string) => (command === "open_page" ? 7 : undefined));
    const report = createUnsentReporter(invoke);
    report("Dewee has 1 draft that would be lost.");
    report(null);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke.mock.calls).toEqual([
      ["open_page", {}],
      ["report_unsent", { page: 7, seq: 1, reason: "Dewee has 1 draft that would be lost." }],
      ["report_unsent", { page: 7, seq: 2, reason: null }],
    ]);
  });

  it("tries to open the page again once", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = vi.fn().mockRejectedValueOnce("busy").mockResolvedValue(4);
    createUnsentReporter(invoke)("Dewee has 1 draft that would be lost.");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith("report_unsent", {
        page: 4,
        seq: 1,
        reason: "Dewee has 1 draft that would be lost.",
      }),
    );
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(["open_page", "open_page", "report_unsent"]);
    expect(error).not.toHaveBeenCalled();
  });

  it("reports nothing when the page cannot open twice, and logs only the host's error", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = vi.fn(async (command: string) => (command === "open_page" ? "seven" : undefined));
    createUnsentReporter(invoke)("Dewee has 1 draft that would be lost.");
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("Could not open this page with the host", expect.any(Error)));
    expect(invoke.mock.calls).toEqual([
      ["open_page", {}],
      ["open_page", {}],
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls) + String(error.mock.calls[0]?.[1])).not.toContain("draft");
  });

  it("logs a report the host refused, and keeps numbering", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = vi.fn().mockResolvedValueOnce(3).mockRejectedValueOnce("denied").mockResolvedValue(undefined);
    const report = createUnsentReporter(invoke);
    report(null);
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("Could not tell the host about unsent work", "denied"));
    report(null);
    await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith("report_unsent", { page: 3, seq: 2, reason: null }));
  });

  it("is the desktop runtime's reportUnsent", () => {
    expect(main).toContain("reportUnsent: createUnsentReporter(hostBridge.invoke),");
  });
});
