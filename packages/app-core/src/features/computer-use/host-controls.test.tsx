// @vitest-environment jsdom

import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, type Locale, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import {
  COMPUTER_USE_OFF,
  type ComputerUseGrant,
  type ComputerUseHost,
  type ComputerUseView,
  type ComputerUseVirtualScreen,
  parseComputerUsePermissions,
  parseComputerUseView,
} from "./host";
import { ComputerUseBar, ComputerUseSection } from "./host-controls";

const VIRTUAL_OFF: ComputerUseVirtualScreen = { optIn: false, status: "off", stopped: false, paused: false };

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
  setVirtualScreen = vi.fn(async (on: boolean) => this.set({ virtualScreen: { ...VIRTUAL_OFF, optIn: on } }));
  stop = vi.fn();
  stopGrant = vi.fn();
  pause = vi.fn(() => this.set({ paused: true, pausedBy: "person" }));
  resume = vi.fn();
  retry = vi.fn();
  dismissGrantFailed = vi.fn(() => this.set({ grantFailed: undefined }));
  keepAwake = vi.fn((minutes: number | null) =>
    this.set({ keepAwake: minutes === null ? undefined : { untilMs: Date.UTC(2026, 0, 1, 12), holding: false } }),
  );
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

  it("names the Windows stop keys and why the screen cannot be reached there", () => {
    const bar = mount(<ComputerUseBar host={new TestHost({ ...RUNNING, platform: "windows" })} />, {});
    expect(bar.container.textContent).toContain("Stop from any app with the stop shortcut (default: Ctrl+Alt+Shift+.)");
    bar.unmount();
    mount(<ComputerUseSection />, {
      host: new TestHost({ platform: "windows", optIn: true, status: "unavailable", unavailable: "provider-unavailable" }),
    });
    expect(screen.getByRole("status").textContent).toContain("Unlock this computer, then try again");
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

describe("the virtual screen setting", () => {
  const toggle = () => screen.queryByRole("checkbox", { name: /Give agents a virtual screen/ }) as HTMLInputElement | null;

  it("is offered only where the host has a virtual screen, off by default", () => {
    mount(<ComputerUseSection />, { host: new TestHost(RUNNING) });
    expect(toggle()).toBeNull();
    cleanup();
    mount(<ComputerUseSection />, { host: new TestHost({ ...RUNNING, platform: "linux", virtualScreen: VIRTUAL_OFF }) });
    expect(toggle()?.checked).toBe(false);
    expect(screen.getByText(/not a security sandbox/)).toBeTruthy();
  });

  it("cannot be turned on while Computer Use is off", () => {
    const host = new TestHost({ platform: "linux", virtualScreen: VIRTUAL_OFF });
    mount(<ComputerUseSection />, { host });
    fireEvent.click(toggle() as HTMLInputElement);
    expect(host.setVirtualScreen).not.toHaveBeenCalled();
  });

  it("turns on through the host, and says a failed save", async () => {
    const host = new TestHost({ ...RUNNING, platform: "linux", virtualScreen: VIRTUAL_OFF });
    mount(<ComputerUseSection />, { host });
    await act(async () => {
      fireEvent.click(toggle() as HTMLInputElement);
    });
    expect(host.setVirtualScreen).toHaveBeenCalledWith(true);
    host.setVirtualScreen.mockRejectedValueOnce(new Error("no"));
    await act(async () => {
      fireEvent.click(toggle() as HTMLInputElement);
    });
    expect(screen.getByRole("alert").textContent).toContain("could not be saved");
  });

  it("says what to install when there is no display server, and tries again", () => {
    const host = new TestHost({
      ...RUNNING,
      platform: "linux",
      virtualScreen: { ...VIRTUAL_OFF, optIn: true, status: "unavailable", unavailable: "virtual-display-missing" },
    });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByText(/Install the “xvfb” package/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(host.retry).toHaveBeenCalled();
  });

  it("is read from the host's view only when whole", () => {
    const base = { optIn: true, status: "running" };
    expect(parseComputerUseView({ ...base, virtualScreen: { optIn: "yes", status: "running" } })?.virtualScreen).toBeUndefined();
    expect(parseComputerUseView({ ...base, virtualScreen: { optIn: true, status: "unavailable" } })?.virtualScreen).toEqual({
      optIn: true,
      status: "unavailable",
      unavailable: "failed",
      stopped: false,
      paused: false,
    });
    const missing = { optIn: true, status: "unavailable", unavailable: "virtual-display-missing", stopped: true };
    expect(parseComputerUseView({ ...base, virtualScreen: missing })?.virtualScreen?.unavailable).toBe("virtual-display-missing");
  });
});

describe("the virtual screen in the stop bar", () => {
  const GRANT: ComputerUseGrant = {
    agentId: "a1",
    agentName: "Scout",
    mode: { access: "control", presence: "background" },
    resource: "desktop:virtual",
    actions: ["pointer.click"],
    expiresAtMs: Date.UTC(2026, 0, 1, 12),
    liveGrants: 1,
    liveAgents: 1,
  };

  it("names who has the virtual screen apart from the computer itself", () => {
    const host = new TestHost({
      ...RUNNING,
      platform: "linux",
      virtualScreen: { ...VIRTUAL_OFF, optIn: true, status: "running", activeGrant: GRANT },
    });
    mount(<ComputerUseBar host={host} />, { host });
    const bar = screen.getByRole("region", { name: "Computer Use" });
    expect(bar.textContent).toContain("Virtual screen:");
    expect(bar.textContent).toContain("can use the virtual screen until");
    expect(bar.textContent).toContain("An agent can ask to use this computer.");
    expect(screen.queryByRole("button", { name: "Resume virtual screen" })).toBeNull();
  });

  it("says when the window for the virtual screen's access is not shown, once", () => {
    const running = { ...VIRTUAL_OFF, optIn: true, status: "running" as const, activeGrant: GRANT, indicator: "not-shown" as const };
    const host = new TestHost({ ...RUNNING, platform: "linux", virtualScreen: running });
    mount(<ComputerUseBar host={host} />, { host });
    const bar = screen.getByRole("region", { name: "Computer Use" });
    expect(bar.textContent).toContain("Virtual screen: Dewee can’t show the small window");

    act(() => host.set({ indicator: "not-shown" }));
    expect(bar.textContent?.match(/can’t show the small window/g)).toHaveLength(1);
  });

  it("offers Resume when only the virtual screen is still stopped", () => {
    const host = new TestHost({
      ...RUNNING,
      platform: "linux",
      virtualScreen: { ...VIRTUAL_OFF, optIn: true, status: "running", stopped: true },
    });
    mount(<ComputerUseBar host={host} />, { host });
    fireEvent.click(screen.getByRole("button", { name: "Resume virtual screen" }));
    expect(host.resume).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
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
        liveGrants: 1,
        liveAgents: 1,
      },
    });
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("status").textContent).toContain("An agent can use this computer until");
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    act(() => host.set({ paused: true }));
    expect(screen.getByRole("status").textContent).toContain(
      "Paused because you used the mouse or keyboard, or because Dewee couldn’t check for that. Resume to continue.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(host.resume).toHaveBeenCalledTimes(1);
    act(() => host.set({ paused: false, stopped: true }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByRole("status").textContent).toContain("Stopped. Nothing runs until you resume.");
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(host.resume).toHaveBeenCalledTimes(2);
  });

  it("pauses, says who paused, and keeps the button's focus", () => {
    const host = new TestHost(RUNNING);
    mount(<ComputerUseBar host={host} />, { host });
    const button = screen.getByRole("button", { name: "Pause" });
    button.focus();
    fireEvent.click(button);
    expect(host.pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toContain("You paused it.");
    expect(screen.getByRole("button", { name: "Resume" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(screen.getByRole("button", { name: /^Stop/ })).toBeDefined();
    act(() => host.set({ pausedBy: "takeover" }));
    expect(screen.getByRole("status").textContent).toContain("Paused because you used the mouse or keyboard. Resume");
  });

  it("says in the bar and in Settings that the server's certificate did not match", () => {
    const host = new TestHost({ ...RUNNING, relay: "offline", certificateRefused: true });
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("status").textContent).toContain("certificate does not match");
    cleanup();
    mount(<ComputerUseSection />, { host });
    expect(screen.getByRole("status").textContent).toContain("certificate does not match");
  });

  it("names the agent with the strongest access and what only that agent can do", () => {
    const grant: ComputerUseGrant = {
      agentId: "agent-1",
      agentName: "Billing helper",
      mode: { access: "control", presence: "foreground" },
      resource: "desktop:dev-1",
      actions: ["pointer.click"],
      expiresAtMs: Date.UTC(2026, 11, 6, 10, 30),
      liveGrants: 1,
      liveAgents: 1,
    };
    const line = (change: Partial<ComputerUseGrant>, locale: Locale) => {
      const host = new TestHost({ ...RUNNING, activeGrant: { ...grant, ...change } });
      const { unmount } = mount(<ComputerUseBar host={host} />, { host, locale });
      const text = screen.getByRole("status").textContent ?? "";
      unmount();
      return text;
    };
    const observe = { access: "observe", presence: "foreground" };
    const folder = "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa";

    expect(line({}, "en")).toContain("“Billing helper” can use this computer until");
    expect(line({}, "en")).not.toContain("permissions are active");
    expect(line({}, "vi")).toContain("“Billing helper” được sử dụng máy tính này đến");
    expect(line({ agentName: undefined }, "vi")).toContain("Một agent được sử dụng máy tính này đến");
    expect(line({ mode: observe, resource: "app:org.example.Notes" }, "en")).toContain("“Billing helper” can see one app until");
    expect(line({ mode: observe, resource: "app:org.example.Notes" }, "vi")).toContain("“Billing helper” được xem một ứng dụng đến");
    expect(line({ actions: ["clipboard.read"], mode: observe }, "en")).toContain("“Billing helper” has access to the clipboard until");
    expect(line({ actions: ["clipboard.read"], mode: observe }, "vi")).toContain("“Billing helper” được truy cập bộ nhớ tạm đến");
    // A folder grant never reads as access to the computer.
    expect(line({ resource: folder, actions: ["files.write"] }, "en")).toContain("can read and change files in a folder you chose until");
    expect(line({ resource: folder, actions: ["files.write"] }, "vi")).toContain("được đọc và thay đổi tệp trong một thư mục bạn chọn đến");
    expect(line({ resource: folder, actions: ["files.read"], mode: observe }, "en")).toContain(
      "can read files in a folder you chose until",
    );
    expect(line({ resource: folder, actions: ["files.read"], mode: observe }, "vi")).toContain(
      "được đọc tệp trong một thư mục bạn chọn đến",
    );

    expect(line({ liveGrants: 2 }, "en")).toContain("2 permissions are active for this agent.");
    expect(line({ liveGrants: 2 }, "vi")).toContain("Agent này đang có 2 quyền còn hiệu lực.");
    expect(line({ liveGrants: 3, liveAgents: 2 }, "en")).toContain("3 permissions are active, held by 2 agents.");
    expect(line({ liveGrants: 3, liveAgents: 2 }, "vi")).toContain("Đang có 3 quyền còn hiệu lực, thuộc về 2 agent.");
  });

  it("keeps an agent's name apart from what Dewee says about it", () => {
    const show = (agentName: string, locale: Locale) => {
      const activeGrant = parseComputerUseView({
        ...RUNNING,
        activeGrant: {
          agentId: "agent-1",
          agentName,
          mode: { access: "control", presence: "foreground" },
          resource: "desktop:dev-1",
          actions: ["pointer.click"],
          expiresAtMs: Date.now(),
        },
      })?.activeGrant;
      const host = new TestHost({ ...RUNNING, activeGrant });
      const { unmount } = mount(<ComputerUseBar host={host} />, { host, locale });
      const status = screen.getByRole("status");
      const name = status.querySelector("bdi");
      const shown = { text: status.textContent ?? "", name: name?.textContent, dir: name?.getAttribute("dir") };
      unmount();
      return shown;
    };
    for (const [name, locale, rest] of [
      ["Nobody", "en", "” can use this computer until"],
      ["No agent", "en", "” can use this computer until"],
      ["Không ai", "vi", "” được sử dụng máy tính này đến"],
      ["עוזר חיוב", "en", "” can use this computer until"],
      ["مساعد الفواتير", "vi", "” được sử dụng máy tính này đến"],
    ] as const) {
      const shown = show(name, locale);
      expect(shown.text).toContain(`“${name}${rest}`);
      expect(shown).toMatchObject({ name, dir: "auto" });
    }
    // A name with nothing to see is no name, and Dewee's own words take no quotes.
    for (const blank of ["\u3164", " \u2800\uffa0", "\u200b\u2067", "\u115f\ufe0f"]) {
      const shown = show(blank, "en");
      expect(shown.text).toContain("An agent can use this computer until");
      expect(shown.text).not.toContain("“");
      expect(shown.name).toBeUndefined();
      expect(show(blank, "vi").text).toContain("Một agent được sử dụng máy tính này đến");
    }
  });

  it("gives the day of an expiry that is not today", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 6, 23, 30) });
    try {
      const text = (expires: Date, locale: Locale) => {
        const activeGrant: ComputerUseGrant = {
          agentId: "agent-1",
          mode: { access: "observe", presence: "foreground" },
          resource: "desktop:dev-1",
          actions: ["screen.capture"],
          expiresAtMs: expires.getTime(),
          liveGrants: 1,
          liveAgents: 1,
        };
        const host = new TestHost({ ...RUNNING, activeGrant });
        const { unmount } = mount(<ComputerUseBar host={host} />, { host, locale });
        const shown = screen.getByRole("status").textContent ?? "";
        unmount();
        return shown;
      };
      expect(text(new Date(2026, 11, 6, 23, 45), "en")).toContain("until 23:45.");
      expect(text(new Date(2026, 11, 7, 7, 10), "en")).toContain("until 7 Dec, 07:10.");
      expect(text(new Date(2026, 11, 7, 7, 10), "vi")).toContain("đến 07:10, 7 thg 12.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the access the host reports as it falls back and ends", () => {
    const control: ComputerUseGrant = {
      agentId: "agent-1",
      agentName: "Billing helper",
      mode: { access: "control", presence: "foreground" },
      resource: "desktop:dev-1",
      actions: ["pointer.click"],
      expiresAtMs: Date.UTC(2026, 11, 6, 10, 30),
      liveGrants: 2,
      liveAgents: 2,
    };
    const host = new TestHost({ ...RUNNING, activeGrant: control });
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.getByRole("status").textContent).toContain("“Billing helper” can use this computer");
    const observe = { ...control, agentId: "agent-2", agentName: "Notes helper", mode: { access: "observe", presence: "foreground" } };
    act(() => host.set({ activeGrant: { ...observe, actions: ["screen.capture"], liveGrants: 1, liveAgents: 1 } }));
    expect(screen.getByRole("status").textContent).toContain("“Notes helper” can see this computer");
    expect(screen.getByRole("status").textContent).not.toContain("Billing helper");
    act(() => host.set({ activeGrant: undefined }));
    expect(screen.getByRole("status").textContent).toContain("An agent can ask to use this computer.");
  });

  it("never shows on a device that has not opted in, whatever the host reports", () => {
    const host = new TestHost({ ...RUNNING, optIn: false, stopped: true });
    const view = mount(<ComputerUseBar host={host} />, { host });
    expect(view.container.innerHTML).toBe("");
    expect(document.documentElement.hasAttribute("data-cu-bar")).toBe(false);
    act(() => host.set({ stopped: false }));
    expect(view.container.innerHTML).toBe("");
  });

  it("shows a stopped device as one compact line with Resume, and opens and hides the details", () => {
    const host = new TestHost({ ...RUNNING, stopped: true });
    mount(<ComputerUseBar host={host} />, { host });
    const bar = screen.getByRole("region", { name: "Computer Use" });
    expect(bar.classList.contains("cu-host-bar-compact")).toBe(true);
    // The state is announced inside the one status region, also while compact.
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Stopped");
    expect(status.textContent).toContain("Nothing runs until you resume");
    expect(document.documentElement.hasAttribute("data-cu-bar")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(host.resume).toHaveBeenCalledTimes(1);
    const toggle = screen.getByRole("button", { name: "Details" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(details?.hidden).toBe(true);
    toggle.focus();
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.textContent).toBe("Hide details");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(details?.hidden).toBe(false);
    expect(screen.getByRole("status")).toBe(status);
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.textContent).toBe("Details");
    expect(bar.classList.contains("cu-host-bar-compact")).toBe(true);
    // The Dewee stop shortcut keeps working while compact.
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(host.stop).toHaveBeenCalledTimes(1);
  });

  it("announces stopping in the same status region it showed while running", () => {
    const host = new TestHost(RUNNING);
    mount(<ComputerUseBar host={host} />, { host });
    const status = screen.getByRole("status");
    act(() => host.set({ stopped: true }));
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toContain("Stopped");
  });

  it("shows the full bar with Stop and no way to hide it while running, also after a resume", () => {
    const host = new TestHost({ ...RUNNING, stopped: true });
    mount(<ComputerUseBar host={host} />, { host });
    act(() => host.set({ stopped: false }));
    const bar = screen.getByRole("region", { name: "Computer Use" });
    expect(bar.classList.contains("cu-host-bar-compact")).toBe(false);
    expect(screen.getByRole("button", { name: /Stop/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Hide details|Details/ })).toBeNull();
    act(() => host.set({ paused: true }));
    expect(screen.queryByRole("button", { name: /Hide details|Details/ })).toBeNull();
  });

  it("names the compact line's buttons in Vietnamese", () => {
    const host = new TestHost({ ...RUNNING, stopped: true });
    mount(<ComputerUseBar host={host} />, { host, locale: "vi" });
    expect(screen.getByRole("button", { name: "Chi tiết" })).toBeTruthy();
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

  it("says when the window that shows who has access is not on screen, or may be covered", () => {
    const said = (locale: Locale, change: Partial<ComputerUseView>) => {
      const host = new TestHost({ ...RUNNING, ...change });
      const { unmount } = mount(<ComputerUseBar host={host} />, { host, locale });
      const text = screen.getByRole("status").textContent ?? "";
      unmount();
      return text;
    };
    expect(said("en", { indicator: "not-shown" })).toContain("so the agent can’t do anything");
    expect(said("vi", { indicator: "not-shown" })).toContain("nên agent chưa thể thao tác");
    expect(said("en", { indicator: "may-be-covered" })).toContain("can be hidden behind other windows on this system");
    expect(said("vi", { indicator: "may-be-covered" })).toContain("có thể bị cửa sổ khác che");
    expect(said("en", {})).not.toContain("small window");
    // Nothing can run, so there is no access to miss.
    expect(said("en", { indicator: "not-shown", stopped: true })).not.toContain("small window");
  });
});

describe("ending one grant from the stop bar", () => {
  const grant = (grantId: string, agentName: string, resource = "desktop:dev-1") => ({
    grantId,
    agentId: `agent-${grantId}`,
    agentName,
    mode: { access: "control", presence: "background" },
    resource,
    actions: ["elements.press"],
    expiresAtMs: Date.now() + 600_000,
  });
  const active = (grants: ReturnType<typeof grant>[]) => ({
    ...grants[0]!,
    liveGrants: grants.length,
    liveAgents: grants.length,
  });
  const withGrants = (...grants: ReturnType<typeof grant>[]) => ({ ...RUNNING, activeGrant: active(grants), grants });

  it("ends the only grant with one press, and keeps the keyboard on the bar once it is gone", () => {
    const host = new TestHost(withGrants(grant("g-1", "Bot")));
    mount(<ComputerUseBar host={host} />, { host });
    const end = screen.getByRole("button", { name: "End access" });
    end.focus();
    fireEvent.click(end);
    expect(host.stopGrant).toHaveBeenCalledWith("g-1");
    expect(host.stop).not.toHaveBeenCalled();
    // Until the host says it is gone, a second press sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Ending…" }));
    expect(host.stopGrant).toHaveBeenCalledTimes(1);
    act(() => host.set({ activeGrant: undefined, grants: undefined }));
    expect(screen.queryByRole("button", { name: /End/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Computer Use" }));
  });

  it("lists several, the virtual screen's among them, and ends the chosen one", () => {
    const host = new TestHost({
      ...withGrants(grant("g-1", "Bot"), grant("g-2", "Scribe", "clipboard:dev-1")),
      virtualScreen: {
        optIn: true,
        status: "running",
        stopped: false,
        paused: false,
        activeGrant: active([grant("g-3", "Painter")]),
        grants: [grant("g-3", "Painter")],
      },
    });
    mount(<ComputerUseBar host={host} />, { host });
    const open = screen.getByRole("button", { name: "End access…" });
    expect(open.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list")).toBeNull();
    fireEvent.click(open);
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[2]!.textContent).toContain("Painter");
    expect(rows[2]!.textContent).toContain("the virtual screen");
    expect(rows[0]!.textContent).not.toContain("permissions are active");
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "End access" }));
    expect(host.stopGrant.mock.calls).toEqual([["g-2"]]);
    // The others can still be ended while this one is ending.
    expect(within(rows[0]!).getByRole("button", { name: "End access" })).toBeTruthy();
    act(() => host.set(withGrants(grant("g-1", "Bot"))));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("offers nothing where the host cannot end one grant or does not list them", () => {
    const listless = new TestHost({ ...RUNNING, activeGrant: active([grant("g-1", "Bot")]) });
    mount(<ComputerUseBar host={listless} />, { host: listless });
    expect(screen.queryByRole("button", { name: /End/ })).toBeNull();
    cleanup();
    const unable = new TestHost(withGrants(grant("g-1", "Bot")));
    (unable as ComputerUseHost).stopGrant = undefined;
    mount(<ComputerUseBar host={unable} />, { host: unable });
    expect(screen.queryByRole("button", { name: /End/ })).toBeNull();
  });

  it("speaks Vietnamese", () => {
    const host = new TestHost(withGrants(grant("g-1", "Bot"), grant("g-2", "Scribe")));
    mount(<ComputerUseBar host={host} />, { host, locale: "vi" });
    fireEvent.click(screen.getByRole("button", { name: "Kết thúc quyền…" }));
    expect(screen.getByRole("list", { name: "Quyền đang hiệu lực" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Kết thúc quyền" })).toHaveLength(2);
  });

  it("reads the listed grants from the host's view, dropping any it cannot read", () => {
    const view = parseComputerUseView({
      optIn: true,
      status: "running",
      grants: [grant("g-1", "Bot"), { ...grant("g-2", "Bot"), grantId: "" }, { grantId: "g-3" }],
    });
    expect(view?.grants?.map((g) => g.grantId)).toEqual(["g-1"]);
    expect(parseComputerUseView({ optIn: true, status: "running" })?.grants).toBeUndefined();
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
      activeGrant: {
        agentId: "a",
        mode: { access: "observe", presence: "background" },
        resource: "r",
        actions: ["x"],
        expiresAtMs: 5,
        liveGrants: 1,
        liveAgents: 1,
      },
      lastActivity: { action: "pointer.click", atMs: 4 },
    });
  });

  it("reads the agent's name and the live counts, and never a count below the grant shown", () => {
    const grant = { agentId: "a", mode: { access: "control", presence: "foreground" }, resource: "r", actions: [], expiresAtMs: 5 };
    const read = (extra: object) =>
      parseComputerUseView({ optIn: true, status: "running", activeGrant: { ...grant, ...extra } })?.activeGrant;
    expect(read({ agentName: "Bot", liveGrants: 3, liveAgents: 2 })).toEqual({ ...grant, agentName: "Bot", liveGrants: 3, liveAgents: 2 });
    expect(read({ agentName: " ", liveGrants: 0, liveAgents: "2" })).toEqual({ ...grant, liveGrants: 1, liveAgents: 1 });
  });

  it("keeps only the indicator notices it knows", () => {
    const raw = { ...COMPUTER_USE_OFF, ...RUNNING };
    expect(parseComputerUseView({ ...raw, indicator: "not-shown" })?.indicator).toBe("not-shown");
    expect(parseComputerUseView({ ...raw, indicator: "may-be-covered" })?.indicator).toBe("may-be-covered");
    for (const other of ["shown", 1, null, undefined]) {
      expect(parseComputerUseView({ ...raw, indicator: other })).not.toHaveProperty("indicator");
    }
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

describe("the macOS permission steps", () => {
  class MacHost extends TestHost {
    steps: { accessibility: string; screenRecording: string } | null;
    constructor(view: Partial<ComputerUseView>, steps: MacHost["steps"]) {
      super(view);
      this.steps = steps;
    }
    permissions = vi.fn(async () => this.steps as never);
    requestPermission = vi.fn(async (_p: string) => {});
    restartApp = vi.fn(async (): Promise<"restarting" | "unsent-work"> => "restarting");
  }
  const MAC_ON: Partial<ComputerUseView> = { platform: "macos", optIn: true, serverSwitch: "on", status: "running" };

  it("asks for each missing permission with one primary action", async () => {
    const host = new MacHost(MAC_ON, { accessibility: "needed", screenRecording: "needed" });
    mount(<ComputerUseSection />, { host });
    const allow = await screen.findByRole("button", { name: /Allow: Accessibility/ });
    expect(allow.className).toContain("btn-p");
    expect(screen.getByRole("button", { name: /Allow: Screen Recording/ }).className).not.toContain("btn-p");
    expect(screen.getAllByText("Not allowed")).toHaveLength(2);
    await act(async () => fireEvent.click(allow));
    expect(host.requestPermission).toHaveBeenCalledWith("accessibility");
    expect(host.permissions.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("points to System Settings once asked, and offers a restart for Screen Recording", async () => {
    const host = new MacHost(MAC_ON, { accessibility: "granted", screenRecording: "asked" });
    mount(<ComputerUseSection />, { host });
    const open = await screen.findByRole("button", { name: /Open System Settings: Screen Recording/ });
    expect(open.className).toContain("btn-p");
    expect(screen.getByText(/restart Dewee so macOS applies it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restart Dewee" }));
    expect(host.restartApp).toHaveBeenCalled();
  });

  it("explains why the restart is held while work is unsent", async () => {
    const host = new MacHost(MAC_ON, { accessibility: "granted", screenRecording: "asked" });
    host.restartApp.mockResolvedValueOnce("unsent-work");
    mount(<ComputerUseSection />, { host });
    const restart = await screen.findByRole("button", { name: "Restart Dewee" });
    fireEvent.click(restart);
    expect((await screen.findByRole("alert")).textContent).toBe("Send or discard your unsent work first, then restart Dewee.");
    await act(async () => fireEvent.click(restart));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("rechecks while one is off and moves on when it is allowed", async () => {
    vi.useFakeTimers();
    try {
      const host = new MacHost(MAC_ON, { accessibility: "asked", screenRecording: "granted" });
      mount(<ComputerUseSection />, { host });
      await act(async () => {});
      expect(screen.getByText(/Privacy & Security › Accessibility/)).toBeTruthy();
      host.steps = { accessibility: "granted", screenRecording: "granted" };
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByText("Both permissions are allowed.")).toBeTruthy();
      const calls = host.permissions.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(host.permissions.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the broker again once both are on after it could not reach the desktop", async () => {
    const host = new MacHost(
      { platform: "macos", optIn: true, serverSwitch: "on", status: "unavailable", unavailable: "provider-unavailable" },
      { accessibility: "granted", screenRecording: "granted" },
    );
    mount(<ComputerUseSection />, { host });
    await screen.findByText("Both permissions are allowed.");
    // The text can be found before React has run the effect that starts the broker.
    await waitFor(() => expect(host.retry).toHaveBeenCalledTimes(1));
  });

  it("shows a recovery line when the request fails", async () => {
    const host = new MacHost(MAC_ON, { accessibility: "needed", screenRecording: "granted" });
    host.requestPermission.mockRejectedValueOnce(new Error("no"));
    mount(<ComputerUseSection />, { host });
    const allow = await screen.findByRole("button", { name: /Allow: Accessibility/ });
    await act(async () => fireEvent.click(allow));
    expect(screen.getByRole("alert").textContent).toMatch(/open System Settings yourself/);
  });

  it("shows nothing when off, on another system, or with nothing to show", async () => {
    for (const [view, steps] of [
      [
        { ...MAC_ON, optIn: false },
        { accessibility: "needed", screenRecording: "needed" },
      ],
      [
        { ...MAC_ON, platform: "linux" },
        { accessibility: "needed", screenRecording: "needed" },
      ],
      [MAC_ON, null],
    ] as const) {
      const host = new MacHost(view as Partial<ComputerUseView>, steps);
      mount(<ComputerUseSection />, { host });
      await act(async () => {});
      expect(screen.queryByText("macOS permissions")).toBeNull();
      cleanup();
    }
  });

  it("speaks Vietnamese", async () => {
    const host = new MacHost(MAC_ON, { accessibility: "needed", screenRecording: "asked" });
    mount(<ComputerUseSection />, { host, locale: "vi" });
    expect(await screen.findByText("Quyền trên macOS")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Cho phép: Trợ năng/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Khởi động lại Dewee" })).toBeTruthy();
  });

  it("reads only known steps from the host", () => {
    expect(parseComputerUsePermissions({ accessibility: "granted", screenRecording: "asked" })).toEqual({
      accessibility: "granted",
      screenRecording: "asked",
    });
    for (const bad of [null, "x", {}, { accessibility: "denied", screenRecording: "granted" }, { accessibility: "granted" }]) {
      expect(parseComputerUsePermissions(bad)).toBeNull();
    }
  });
});

const HELD: ComputerUseGrant = {
  agentId: "agent-1",
  agentName: "Bot",
  mode: { access: "control", presence: "foreground" },
  resource: "desktop:dev-1",
  actions: ["pointer.click"],
  expiresAtMs: Date.UTC(2026, 0, 1, 12),
  liveGrants: 1,
  liveAgents: 1,
};

describe("keeping the computer awake", () => {
  it("is off until chosen, says the computer stays unlocked, and turns on for the chosen time", () => {
    const host = new TestHost(RUNNING);
    mount(<ComputerUseSection />, { host });
    expect(screen.getByText(/stays unlocked while you are away/)).toBeTruthy();
    expect(host.keepAwake).not.toHaveBeenCalled();
    const time = screen.getByRole("combobox", { name: "For how long" }) as HTMLSelectElement;
    expect(time.value).toBe("60");
    fireEvent.change(time, { target: { value: "240" } });
    fireEvent.click(screen.getByRole("button", { name: "Keep awake" }));
    expect(host.keepAwake).toHaveBeenLastCalledWith(240);
    expect(screen.getByText(/It starts when an agent has access/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Let it sleep" }));
    expect(host.keepAwake).toHaveBeenLastCalledWith(null);
  });

  it("is not offered while Computer Use is off or stopped, or by a host that cannot", () => {
    for (const view of [{ optIn: true }, { ...RUNNING, stopped: true }]) {
      mount(<ComputerUseSection />, { host: new TestHost(view) });
      expect(screen.queryByRole("button", { name: "Keep awake" })).toBeNull();
      cleanup();
    }
    const host = new TestHost(RUNNING);
    Object.assign(host, { keepAwake: undefined });
    mount(<ComputerUseSection />, { host });
    expect(screen.queryByRole("button", { name: "Keep awake" })).toBeNull();
  });

  it("is one press in the stop bar while an agent has access, and says while it holds", () => {
    const host = new TestHost(RUNNING);
    mount(<ComputerUseBar host={host} />, { host });
    expect(screen.queryByRole("button", { name: /Keep awake/ })).toBeNull();
    act(() => host.set({ activeGrant: HELD }));
    fireEvent.click(screen.getByRole("button", { name: "Keep awake · 1 hour" }));
    expect(host.keepAwake).toHaveBeenLastCalledWith(60);
    act(() => host.set({ keepAwake: { untilMs: HELD.expiresAtMs, holding: true } }));
    expect(screen.getByText(/Keeping this computer awake and unlocked until/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("unlocked until");
    expect(screen.getByRole("button", { name: /^Stop/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Let it sleep" }));
    expect(host.keepAwake).toHaveBeenLastCalledWith(null);
  });

  it("does not promise an unlocked computer on Windows, where a lock can still happen", () => {
    const host = new TestHost({ ...RUNNING, platform: "windows", keepAwake: { untilMs: HELD.expiresAtMs, holding: true } });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByText(/can still lock it/)).toBeTruthy();
    expect(screen.getByText(/Keeping this computer awake until/)).toBeTruthy();
    expect(screen.queryByText(/unlocked/)).toBeNull();
  });

  it("says why it ended, in Vietnamese too", () => {
    const host = new TestHost({ ...RUNNING, keepAwakeEnded: "locked" });
    mount(<ComputerUseSection />, { host });
    expect(screen.getByText("Keep awake ended: the screen was locked.")).toBeTruthy();
    cleanup();
    mount(<ComputerUseSection />, { host: new TestHost({ ...RUNNING, keepAwakeEnded: "unavailable" }), locale: "vi" });
    expect(screen.getByText(/Dewee không giữ được máy này thức/)).toBeTruthy();
  });

  it("says why Computer Use turned off after the person removed this computer", () => {
    mount(<ComputerUseSection />, { host: new TestHost({ removedHere: true }) });
    expect(screen.getByText(/You removed this computer/)).toBeTruthy();
  });

  it("reads the host's keep-awake state and drops what it does not know", () => {
    const raw = { optIn: true, status: "running", keepAwake: { untilMs: 5, holding: true }, keepAwakeEnded: "later" };
    const view = parseComputerUseView(raw);
    expect(view?.keepAwake).toEqual({ untilMs: 5, holding: true });
    expect(view?.keepAwakeEnded).toBeUndefined();
    expect(view?.removedHere).toBeUndefined();
    expect(parseComputerUseView({ ...raw, keepAwake: { holding: true } })?.keepAwake).toBeUndefined();
  });
});
