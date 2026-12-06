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
  dismissGrantFailed = vi.fn(() => this.set({ grantFailed: undefined }));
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

  it("says Computer Use is stopped while the workspace's switch cannot be confirmed", () => {
    mount(<ComputerUseSection />, { host: new TestHost({ optIn: true, serverSwitch: "unconfirmed" }) });
    expect(screen.getByRole("status").textContent).toContain("Can’t confirm that Computer Use is on for your workspace");
  });

  it("shows unavailable with the reason and offers Try again where it can help", () => {
    const host = new TestHost({ optIn: true, serverSwitch: "on", status: "unavailable", unavailable: "ended-early" });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByRole("status").textContent).toContain("stopped while starting");
    expect(screen.getByRole("status").textContent).not.toContain("glibc");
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

  it("says why the screen cannot be reached in each system's words", () => {
    const linux = mount(<ComputerUseSection />, {
      host: new TestHost({ platform: "linux", optIn: true, status: "unavailable", unavailable: "provider-unavailable" }),
    });
    expect(screen.getByRole("status").textContent).toContain(
      "Computer Use on Linux needs PipeWire 1.0 or later (Ubuntu 24.04, Fedora 40 or later)",
    );
    linux.unmount();
    mount(<ComputerUseSection />, {
      host: new TestHost({ platform: "macos", optIn: true, status: "unavailable", unavailable: "provider-unavailable" }),
    });
    expect(screen.getByRole("status").textContent).toContain("screen recording and accessibility permissions");
  });

  it("explains a Gateway address the broker refused and a device the server refused", () => {
    const refused = mount(<ComputerUseSection />, {
      host: new TestHost({ optIn: true, status: "unavailable", unavailable: "gateway-address-refused" }),
    });
    expect(screen.getByRole("status").textContent).toContain("could not use your server’s Gateway address");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    refused.unmount();
    mount(<ComputerUseSection />, { host: new TestHost({ ...RUNNING, notConnected: "server-refused" }) });
    expect(screen.getByRole("status").textContent).toContain("the server refused this device");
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

  it("names the system's global stop keys, which work from any app", () => {
    const mac = mount(<ComputerUseBar host={new TestHost({ ...RUNNING, platform: "macos" })} />, {});
    expect(mac.container.textContent).toContain("Stop from any app with the stop shortcut (default: ⌃⌥⌘.)");
    expect(mac.container.textContent).toContain("Control+Option+Command+Period");
    mac.unmount();
    const linux = mount(<ComputerUseBar host={new TestHost({ ...RUNNING, platform: "linux" })} />, {});
    expect(linux.container.textContent).toContain("Stop from any app with the stop shortcut (default: Ctrl+Alt+Super+.)");
    expect(linux.container.textContent).toContain("In Dewee:");
  });

  it("keeps the screens above it clear while it shows", () => {
    const host = new TestHost(RUNNING);
    const view = mount(<ComputerUseBar host={host} />, { host });
    const root = document.documentElement;
    expect(root.hasAttribute("data-cu-bar")).toBe(true);
    expect(root.style.getPropertyValue("--cu-bar-space")).toMatch(/^\d+px$/);
    act(() => host.set({ status: "off" }));
    expect(root.hasAttribute("data-cu-bar")).toBe(false);
    expect(root.style.getPropertyValue("--cu-bar-space")).toBe("");
    view.unmount();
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

  it("says when an approval did not take effect, until it is dismissed", () => {
    const host = new TestHost({ ...RUNNING, grantFailed: "not-created" });
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("alert").textContent).toContain(
      "Your approval didn’t take effect, so the agent can’t use this computer yet. Ask the agent to try again.",
    );
    expect(screen.getByRole("status").textContent).toContain("An agent can ask to use this computer.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(host.dismissGrantFailed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when access needs approving again, in either language", () => {
    const host = new TestHost({ ...RUNNING, grantFailed: "approve-again" });
    const en = mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("alert").textContent).toBe("Computer Use access needs approving again. Ask the agent to try again.");
    en.unmount();
    mount(<ComputerUseBar host={host} />, { host, locale: "vi" });
    expect(screen.getByRole("alert").textContent).toBe("Cần cho phép lại quyền điều khiển máy tính. Hãy nhờ agent thử lại.");
    expect(screen.getByRole("button", { name: "Đóng" })).toBeTruthy();
  });
});

describe("reading the host's view", () => {
  it("takes the host's shape and nothing else", () => {
    expect(parseComputerUseView(null)).toBeNull();
    expect(parseComputerUseView({ optIn: true, status: "maybe" })).toBeNull();
    expect(parseComputerUseView({ optIn: true, status: "off", platform: "beos" })?.platform).toBe("other");
    expect(
      parseComputerUseView({
        platform: "linux",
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
      platform: "linux",
      optIn: true,
      serverSwitch: "on",
      status: "running",
      stopped: false,
      paused: false,
      activeGrant: { agentId: "a", mode: { access: "observe", presence: "background" }, resource: "r", actions: ["x"], expiresAtMs: 5 },
      lastActivity: { action: "pointer.click", atMs: 4 },
    });
  });

  it("keeps only the approval failures it knows", () => {
    const base = { optIn: true, status: "running", stopped: false, paused: false };
    expect(parseComputerUseView({ ...base, grantFailed: "not-created" })?.grantFailed).toBe("not-created");
    expect(parseComputerUseView({ ...base, grantFailed: "approve-again" })?.grantFailed).toBe("approve-again");
    const unknown = parseComputerUseView({ ...base, grantFailed: "something-new" });
    expect(unknown?.status).toBe("running");
    expect(unknown && "grantFailed" in unknown).toBe(false);
  });
});
