// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  memoryStorage,
  SANDBOX_PROXY_READY,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import { loadDemoView } from "./demo-view-loader";

vi.mock("./demo-view-loader", async () => {
  const real = await vi.importActual<typeof import("./demo-view-loader")>("./demo-view-loader");
  return { loadDemoView: vi.fn(real.loadDemoView) };
});

const VIEW_ORIGIN = "http://127.0.0.1:5174";
const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };

function show() {
  useDock.getState().setApps([LICH]);
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    appViewOrigin: VIEW_ORIGIN,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <MiniAppPanel appId="lich" onClose={() => {}} />
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

const frame = () => screen.findByTitle("Lịch mini-app") as Promise<HTMLIFrameElement>;

function fromProxy(el: HTMLIFrameElement, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: el.contentWindow, origin: VIEW_ORIGIN }));
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(loadDemoView).mockClear();
  useDock.getState().setApps([]);
});

describe("mini-app panel recovery", () => {
  it("a view that never finishes the handshake stops after 10 s, and Reopen starts a fresh session", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const remove = vi.spyOn(window, "removeEventListener");
    show();
    const first = await frame();
    const stale = first.contentWindow as Window;
    act(() => vi.advanceTimersByTime(10_500));
    expect(screen.getByText("Lịch stopped")).toBeTruthy();
    expect(screen.getByText(/didn't start in time/)).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
    // The timed-out session no longer listens.
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function));

    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    const second = await frame();
    expect(second).not.toBe(first);
    const sent = vi.spyOn(second.contentWindow as Window, "postMessage").mockImplementation(() => {});
    // The old frame's window is not this session's proxy.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} },
          source: stale,
          origin: VIEW_ORIGIN,
        }),
      );
    });
    expect(sent).not.toHaveBeenCalled();
    fromProxy(second, { jsonrpc: "2.0", method: SANDBOX_PROXY_READY, params: {} });
    const session = (sent.mock.calls[0]?.[0] as { session?: string } | undefined)?.session ?? "";
    const fromView = (message: unknown) => fromProxy(second, { session, message });
    fromView({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const messages = sent.mock.calls.map(([m]) => (m as { message: { id?: unknown; method?: string } }).message);
    expect(messages.map((m) => m.id ?? m.method)).toEqual(["ui/notifications/sandbox-resource-ready", 1, "ui/notifications/tool-result"]);
    // A full new timeout window: finishing the handshake in time keeps it running.
    act(() => vi.advanceTimersByTime(10_500));
    expect(screen.queryByText("Lịch stopped")).toBeNull();
    remove.mockRestore();
  });

  it("a view that fails to load says so by name, and Try again opens it", async () => {
    vi.mocked(loadDemoView).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    show();
    // The query retries once before it reports the error.
    expect(await screen.findByText("Couldn't open Lịch", undefined, { timeout: 4000 })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\blich\b/);
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await frame()).toBeTruthy();
    expect(loadDemoView).toHaveBeenCalledTimes(3);
  });

  it("keeps the panel's Try again in place, busy, until the view loads", async () => {
    const real = await vi.importActual<typeof import("./demo-view-loader")>("./demo-view-loader");
    let release: () => void = () => {};
    vi.mocked(loadDemoView)
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(real.loadDemoView());
          }),
      );
    show();
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
    fireEvent.click(retry);
    await vi.waitFor(() => expect(loadDemoView).toHaveBeenCalledTimes(3));
    expect(retry.isConnected).toBe(true);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Couldn't open Lịch")).toBeTruthy();
    act(() => release());
    expect(await frame()).toBeTruthy();
    expect(screen.queryByText("Couldn't open Lịch")).toBeNull();
  });
});
