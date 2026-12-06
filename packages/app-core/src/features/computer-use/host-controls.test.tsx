// @vitest-environment jsdom

import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, type Locale, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import { COMPUTER_USE_OFF, type ComputerUseHost, type ComputerUseView, parseComputerUseView } from "./host";
import { ComputerUseBar, ComputerUseSection } from "./host-controls";

class TestHost implements ComputerUseHost {
  private current: ComputerUseView;
  private listeners = new Set<() => void>();
  constructor(view: Partial<ComputerUseView> = {}) {
    this.current = { ...COMPUTER_USE_OFF, ...view };
  }
  view = () => this.current;
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  set(next: Partial<ComputerUseView>) {
    this.current = { ...this.current, ...next };
    for (const l of this.listeners) l();
  }
  setOptIn = vi.fn(async (on: boolean) => this.set({ optIn: on }));
  stop = vi.fn();
  resume = vi.fn();
  retry = vi.fn();
}

function mount(
  node: ReactNode,
  { host, platform = "desktop", locale = "en" }: { host?: ComputerUseHost; platform?: Platform; locale?: Locale },
) {
  const runtime: Runtime = {
    platform,
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
    ...(host ? { computerUse: host } : {}),
  };
  return render(<RuntimeProvider runtime={runtime}>{node}</RuntimeProvider>);
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(cleanup);

const RUNNING: Partial<ComputerUseView> = { optIn: true, serverSwitch: "on", status: "running", relay: "attached" };

describe("the Computer Use setting", () => {
  it("is off by default and turns the device opt-in on through the host", async () => {
    const host = new TestHost();
    mount(<ComputerUseSection />, { host });
    const toggle = screen.getByRole("checkbox", { name: /Let agents use this computer/ }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByRole("status").textContent).toContain("Off");
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(host.setOptIn).toHaveBeenCalledWith(true);
    expect(toggle.checked).toBe(true);
  });

  it("says why when the workspace has not turned it on", () => {
    mount(<ComputerUseSection />, { host: new TestHost({ optIn: true, serverSwitch: "off" }) });
    expect(screen.getByRole("status").textContent).toContain("Your workspace has not turned on Computer Use.");
  });

  it("shows unavailable with the reason and offers Try again where it can help", () => {
    const host = new TestHost({ optIn: true, serverSwitch: "on", status: "unavailable", unavailable: "ended-early" });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByRole("status").textContent).toContain("glibc 2.39 and PipeWire 1.0");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(host.retry).toHaveBeenCalled();
  });

  it("cannot be turned on where Computer Use can never run", () => {
    const host = new TestHost({ status: "unavailable", unavailable: "macos-too-old" });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByRole("status").textContent).toContain("macOS 12.3 or later");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(host.setOptIn).not.toHaveBeenCalled();
  });

  it("keeps the opt-in usable when the broker is missing from the install", async () => {
    const host = new TestHost({ optIn: true, serverSwitch: "on", status: "unavailable", unavailable: "missing" });
    mount(<ComputerUseSection />, { host });
    const toggle = screen.getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(host.setOptIn).toHaveBeenCalledWith(false);
  });

  it("asks to sign in again when the sign-in cannot use Computer Use", () => {
    mount(<ComputerUseSection />, { host: new TestHost({ ...RUNNING, notConnected: "sign-in-again" }) });
    expect(screen.getByRole("status").textContent).toContain("sign in again to use Computer Use");
  });

  it("says the device is not connected when the server has no Gateway address", () => {
    mount(<ComputerUseSection />, { host: new TestHost({ ...RUNNING, notConnected: "no-socket-configured" }) });
    expect(screen.getByRole("status").textContent).toContain("no public Gateway address");
  });

  it("is not shown on the web or without a host", () => {
    const web = mount(<ComputerUseSection />, { host: new TestHost(), platform: "web" });
    expect(web.container.innerHTML).toBe("");
    cleanup();
    const none = mount(<ComputerUseSection />, {});
    expect(none.container.innerHTML).toBe("");
  });

  it("explains a failed save", async () => {
    const host = new TestHost();
    host.setOptIn.mockRejectedValueOnce(new Error("disk"));
    mount(<ComputerUseSection />, { host });
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox"));
    });
    expect(screen.getByRole("alert").textContent).toContain("could not be saved");
  });
});

describe("the stop bar", () => {
  it("shows only while the broker runs", () => {
    const host = new TestHost({ optIn: true, serverSwitch: "on", status: "starting" });
    const view = mount(<ComputerUseBar host={host} />, { host });
    expect(view.container.innerHTML).toBe("");
    act(() => host.set({ status: "running" }));
    expect(screen.getByRole("region", { name: "Computer Use" })).toBeTruthy();
    act(() => host.set({ status: "off" }));
    expect(view.container.innerHTML).toBe("");
  });

  it("stops with its button and with the shortcut", () => {
    const host = new TestHost(RUNNING);
    mount(<ComputerUseBar host={host} />, { host });
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(host.stop).toHaveBeenCalledTimes(2);
  });

  it("shows the active grant, paused and stopped, and resumes", () => {
    const host = new TestHost({
      ...RUNNING,
      activeGrant: {
        agentId: "agent-1",
        mode: { access: "control", presence: "foreground" },
        resource: "desktop:dev-1",
        actions: ["pointer.click"],
        expiresAtMs: Date.UTC(2026, 11, 6, 10, 30),
      },
    });
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("status").textContent).toContain("An agent can use this computer until");
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    act(() => host.set({ paused: true }));
    expect(screen.getByRole("status").textContent).toContain("Paused because you used the mouse or keyboard");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(host.resume).toHaveBeenCalledTimes(1);
    act(() => host.set({ paused: false, stopped: true }));
    expect(screen.getByRole("status").textContent).toContain("Stopped. Nothing runs until you resume.");
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(host.resume).toHaveBeenCalledTimes(2);
  });
});

describe("reading the host's view", () => {
  it("takes the host's shape and nothing else", () => {
    expect(parseComputerUseView(null)).toBeNull();
    expect(parseComputerUseView({ optIn: true, status: "maybe" })).toBeNull();
    expect(
      parseComputerUseView({
        optIn: true,
        serverSwitch: "on",
        status: "running",
        stopped: false,
        paused: false,
        activeGrant: {
          agentId: "a",
          mode: { access: "observe", presence: "background" },
          resource: "r",
          actions: ["x", 1],
          expiresAtMs: 5,
        },
        lastActivity: { action: "pointer.click", atMs: 4 },
        relayKey: "never shown",
      }),
    ).toEqual({
      optIn: true,
      serverSwitch: "on",
      status: "running",
      stopped: false,
      paused: false,
      activeGrant: { agentId: "a", mode: { access: "observe", presence: "background" }, resource: "r", actions: ["x"], expiresAtMs: 5 },
      lastActivity: { action: "pointer.click", atMs: 4 },
    });
  });
});
