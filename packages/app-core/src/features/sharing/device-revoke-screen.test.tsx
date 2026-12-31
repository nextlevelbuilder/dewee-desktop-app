// @vitest-environment jsdom

import { type CapabilityMap, type ClientMethod, type FixtureHandler, NoAnswerError, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { lazy } from "react";
import { describe, expect, it, vi } from "vitest";
import { Gate } from "../../app";
import Devices from "../../screens/devices";
import { createDeviceHandlers } from "./demo";
import { registerScreenTestEnv, setup } from "./screen-test-utils";
import { DEVICES_LIVE_RECHECK_MS } from "./use-devices";

registerScreenTestEnv();

const MAC = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";
const CHROME = "1c7a4d2f-9e3b-4d66-8c2f-3a5b7d9e1f23";
// TanStack Query's first automatic retry waits about a second.
const AFTER_RETRY = { timeout: 4000 };

/** Rows exactly as the server sends them. */
const served = () => [
  {
    kind: "desktop",
    id: MAC,
    name: "Front desk",
    platform: "macos",
    broker_version: "0.4.1",
    last_seen_at: "2026-12-20T08:00:00Z",
    state: "online",
  },
  { kind: "browser", id: CHROME, name: "", platform: "chrome", broker_version: null, last_seen_at: null, state: "offline" },
];
const grantOn = (device: string) => ({
  kind: "browser",
  id: "2d8b5e3a-0f4c-4e77-9d3a-4b6c8e0f2a34",
  device_id: device,
  agents: [{ id: "a1", name: "Sales Assistant" }],
  access: "read",
  sites: ["shop.example"],
  tab_only: false,
  scope_summary: "Read pages on shop.example",
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  state: "active",
});

type Handlers = Partial<Record<ClientMethod, FixtureHandler>>;
function open(over: Handlers = {}, opts: { capabilities?: CapabilityMap; locale?: "en" | "vi"; devices?: Record<string, unknown>[] } = {}) {
  return setup(Devices, {
    demo: false,
    devices: "live",
    locale: opts.locale,
    capabilities: opts.capabilities ?? { "device-grants": "live" },
    handlers: { ...createDeviceHandlers(opts.devices ?? served(), [grantOn(CHROME)]), ...over },
  });
}
const calls = (request: ReturnType<typeof open>["request"], method: ClientMethod) =>
  request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);

describe("Why a computer lacks background actions", () => {
  const computer = (name: string, extra: Record<string, unknown>) => ({
    kind: "desktop",
    id: `${name}-id`,
    name,
    platform: "linux",
    broker_version: "0.4.1",
    last_seen_at: null,
    state: "online",
    ...extra,
  });

  it("says so for each computer that lacks them, and nothing where it has them or nothing is known", async () => {
    open(
      {},
      {
        devices: [
          computer("Old", { background_reason: "not_reported" }),
          computer("Wayland", { background_reason: "unsupported_compositor" }),
          computer("Newer", { background_reason: "something_new" }),
          computer("Reader", { background_actions: ["elements.find", "elements.read"] }),
          computer("Full", { background_actions: ["elements.find", "elements.read", "elements.press"] }),
          computer("Away", { state: "offline", background_reason: "not_implemented" }),
          computer("Silent", {}),
        ],
      },
    );
    const row = async (name: string) => (await screen.findByText(`${name} · Linux`)).closest("li")!;
    expect((await row("Old")).textContent).toContain("update Dewee Desktop on that computer");
    expect((await row("Wayland")).textContent).toContain("this desktop session has no supported way");
    expect((await row("Newer")).textContent).toContain("No background actions on this computer.");
    expect((await row("Reader")).textContent).toContain("can only look at apps");
    for (const name of ["Full", "Away", "Silent"]) {
      expect((await row(name)).textContent).not.toMatch(/background/i);
    }
  });

  it("says it in Vietnamese", async () => {
    open({}, { locale: "vi", devices: [computer("Cu", { platform: "macos", background_reason: "permission_missing" })] });
    expect(await screen.findByText(/thiếu quyền trợ năng/)).toBeTruthy();
  });

  it("names the accessibility service on Linux and the permission elsewhere", async () => {
    open(
      {},
      {
        devices: [
          computer("Tux", { background_reason: "permission_missing" }),
          computer("Apple", { platform: "macos", background_reason: "permission_missing" }),
        ],
      },
    );
    const row = async (title: string) => (await screen.findByText(title)).closest("li")!;
    expect((await row("Tux · Linux")).textContent).toContain("no accessibility service running");
    expect((await row("Apple · macOS")).textContent).toContain("the accessibility permission is missing");
  });
});

describe("What a computer is doing and what waits there", () => {
  const computer = (name: string, extra: Record<string, unknown>) => ({
    kind: "desktop",
    id: `${name}-id`,
    name,
    platform: "macos",
    broker_version: "0.4.1",
    last_seen_at: null,
    state: "online",
    ...extra,
  });
  const row = async (name: string) => (await screen.findByText(`${name} · macOS`)).closest("li")!;
  const busy = { running_actions: 1, queued_actions: 2, pending_approvals: 1, pending_access_requests: 2 };

  it("says what waits for the person, what runs and what waits its turn, only for an online computer", async () => {
    open(
      {},
      {
        devices: [
          computer("Busy", busy),
          computer("Held", { control_state: "stopped" }),
          computer("Quiet", { control_state: "running" }),
          computer("Away", { state: "offline", control_state: "paused", ...busy }),
        ],
      },
    );
    const text = (await row("Busy")).textContent;
    expect(text).toContain("2 requests for access are waiting for an answer on that computer.");
    expect(text).toContain("1 action is waiting for approval on that computer.");
    expect(text).toContain("An agent is doing something there now.");
    expect(text).toContain("2 more actions are waiting their turn.");
    expect((await row("Held")).textContent).toContain("Stopped on that computer.");
    for (const name of ["Quiet", "Away"]) {
      expect((await row(name)).textContent).not.toMatch(/waiting|Paused|Stopped|doing something/);
    }
  });

  it("says it in Vietnamese", async () => {
    open({}, { locale: "vi", devices: [computer("Cu", { control_state: "paused", pending_approvals: 2 })] });
    expect(await screen.findByText("2 thao tác đang chờ được duyệt trên máy đó.")).toBeTruthy();
    expect(screen.getByText(/^Đang tạm dừng trên máy đó/)).toBeTruthy();
  });

  it("reads the list again on a timer while a computer is online, and not otherwise", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending = 1;
      const online = open({
        "browser.device.list": () => ({ devices: [computer("Busy", pending ? { pending_approvals: pending } : {})] }),
      });
      expect(await screen.findByText("1 action is waiting for approval on that computer.")).toBeTruthy();
      pending = 0;
      await act(() => vi.advanceTimersByTimeAsync(DEVICES_LIVE_RECHECK_MS));
      await waitFor(() => expect(screen.queryByText(/waiting for approval/)).toBeNull());
      expect(calls(online.request, "browser.device.list")).toHaveLength(2);
      cleanup();

      const offline = open({}, { devices: [computer("Away", { state: "offline" })] });
      expect(await screen.findByText("Away · macOS")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(DEVICES_LIVE_RECHECK_MS * 3));
      expect(calls(offline.request, "browser.device.list")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("A timed read that fails", () => {
  const busy = {
    kind: "desktop",
    id: "d1",
    name: "Busy",
    platform: "macos",
    broker_version: "0.4.1",
    last_seen_at: null,
    state: "online",
    pending_approvals: 1,
  };

  it("keeps the list and says it could not be refreshed, until a later read succeeds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let down = false;
      open({
        "browser.device.list": () => {
          if (down) throw new NoAnswerError();
          return { devices: [busy] };
        },
      });
      expect(await screen.findByText("Busy · macOS")).toBeTruthy();
      down = true;
      await act(() => vi.advanceTimersByTimeAsync(DEVICES_LIVE_RECHECK_MS));
      expect(await screen.findByText("Couldn’t refresh just now. This shows what was last read.")).toBeTruthy();
      expect(screen.getByText("Busy · macOS")).toBeTruthy();
      expect(screen.queryByText("Couldn’t load your devices")).toBeNull();
      down = false;
      await act(() => vi.advanceTimersByTimeAsync(DEVICES_LIVE_RECHECK_MS));
      await waitFor(() => expect(screen.queryByText(/Couldn’t refresh/)).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops showing the list once access is refused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let refused = false;
      open({
        "browser.device.list": () => {
          if (refused) throw new RpcError({ code: "PERMISSION_DENIED", message: "no" });
          return { devices: [busy] };
        },
      });
      expect(await screen.findByText("Busy · macOS")).toBeTruthy();
      refused = true;
      await act(() => vi.advanceTimersByTimeAsync(DEVICES_LIVE_RECHECK_MS));
      await waitFor(() => expect(screen.queryByText("Busy · macOS")).toBeNull(), AFTER_RETRY);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Removing a device", () => {
  it("shows the served rows and removes one after a named confirmation, under a key, then reads again", async () => {
    const { request } = open();
    expect(await screen.findByText("Front desk · macOS")).toBeTruthy();
    expect(screen.getByText("Dewee Desktop · broker v0.4.1")).toBeTruthy();
    expect(screen.getByText("Browser with the Dewee extension")).toBeTruthy();
    // The screen can revoke now, so it no longer calls itself read-only.
    expect(screen.queryByText("Read-only preview")).toBeNull();
    const remove = screen.getByRole("button", { name: "Remove Front desk" });
    remove.focus();
    fireEvent.click(remove);
    const dialog = screen.getByRole("dialog", { name: "Remove this device?" });
    expect(within(dialog).getByText(/^Front desk will be removed from your devices/)).toBeTruthy();
    expect(calls(request, "devices.revoke")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove device" }));
    expect(await within(dialog).findByText("Removed")).toBeTruthy();
    const [params] = calls(request, "devices.revoke");
    expect(params?.deviceId).toBe(MAC);
    expect(params?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls(request, "browser.device.list")).toHaveLength(2);
    expect(calls(request, "devices.grants.list").length).toBeGreaterThanOrEqual(2);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Front desk · macOS")).toBeNull();
    // Its button is gone, so the keyboard lands on the Devices heading and not on the page body.
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Devices" }));
  });

  it("sends nothing when the person keeps the device", async () => {
    const { request } = open();
    // A device the server has no name for is still listed and can be removed.
    fireEvent.click(await screen.findByRole("button", { name: "Remove Unnamed device" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Keep device" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls(request, "devices.revoke")).toHaveLength(0);
  });

  it("keeps the row until the server answers, and never resends an unknown outcome by itself", async () => {
    let fail: (() => void) | undefined;
    const handlers = createDeviceHandlers(served(), []);
    const { request } = open({
      "devices.revoke": (params, emit) =>
        fail
          ? handlers["devices.revoke"]!(params, emit)
          : new Promise((_, reject) => {
              fail = () => reject(new NoAnswerError());
            }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Remove Front desk" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove device" }));
    expect(await within(dialog).findByText("Removing…")).toBeTruthy();
    expect(screen.getByText("Front desk · macOS")).toBeTruthy();
    fail?.();
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    expect(calls(request, "browser.device.list")).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(calls(request, "devices.revoke")).toHaveLength(1);
    // Only the person sends it again, under the same key.
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText("Removed")).toBeTruthy();
    const [first, second] = calls(request, "devices.revoke");
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
  });

  it("keeps the answer on screen when the list cannot be read again, or comes back empty", async () => {
    let reads = 0;
    const one = served().slice(0, 1);
    const handlers = createDeviceHandlers(one, []);
    open({
      ...handlers,
      "browser.device.list": (p, emit) => {
        reads += 1;
        if (reads > 1) throw new NoAnswerError();
        return handlers["browser.device.list"]!(p, emit);
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Remove Front desk" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove device" }));
    expect(await within(screen.getByRole("dialog")).findByText("Removed", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText("Couldn’t load your devices")).toBeTruthy();
    cleanup();
    open(createDeviceHandlers(one, []));
    fireEvent.click(await screen.findByRole("button", { name: "Remove Front desk" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove device" }));
    expect(await within(screen.getByRole("dialog")).findByText("Removed")).toBeTruthy();
    expect(screen.getByText("No devices enrolled yet")).toBeTruthy();
  });

  it.each([
    [
      "PERMISSION_DENIED",
      "Nothing was removed. Only the person who enrolled this device can remove it; check that you’re signed in with that account.",
    ],
    ["NOT_FOUND", "This device is no longer in your list. Your devices have been read again."],
  ])("explains a refused removal (%s) without a retry", async (code, text) => {
    const { request } = open({ "devices.revoke": () => Promise.reject(new RpcError({ code, message: code })) });
    fireEvent.click(await screen.findByRole("button", { name: "Remove Front desk" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove device" }));
    expect(await within(dialog).findByText(text)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(calls(request, "devices.revoke")).toHaveLength(1);
  });

  it("speaks Vietnamese throughout", async () => {
    open({}, { locale: "vi" });
    fireEvent.click(await screen.findByRole("button", { name: "Gỡ Front desk" }));
    const dialog = screen.getByRole("dialog", { name: "Gỡ thiết bị này?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Gỡ thiết bị" }));
    expect(await within(dialog).findByText("Đã gỡ")).toBeTruthy();
  });

  it("offers no removal while the server does not report the devices group's revokes", async () => {
    open({}, { capabilities: { "device-grants": "gated" } });
    expect(await screen.findByText("Front desk · macOS")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });
});

describe("Devices without a connection", () => {
  it("says so with a retry instead of loading without end", async () => {
    const online = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    const { onlineManager } = await import("@tanstack/react-query");
    onlineManager.setOnline(false);
    try {
      open({
        "browser.device.list": () => {
          throw new NoAnswerError();
        },
      });
      expect(await screen.findByText("Check your connection and try again. Nothing changed on any device.", {}, AFTER_RETRY)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
      if (online) Reflect.deleteProperty(navigator, "onLine");
    }
  });
});

const LazyDevices = lazy(async () => ({ default: Devices }));
const GatedDevices = () => <Gate route={{ feature: "devices", component: LazyDevices }} />;

describe("Devices behind the server's gate", () => {
  it.each([
    ["scope-required", "en", "Your sign-in doesn't include this", "Sign in again"],
    ["scope-required", "vi", "Lần đăng nhập này chưa bao gồm tính năng này", "Đăng nhập lại"],
    ["off", "en", "Turned off on this server", null],
    ["off", "vi", "Máy chủ đang tắt tính năng này", null],
  ] as const)("explains %s in %s and asks the server for no device", async (reason, locale, title, signIn) => {
    const { request } = setup(GatedDevices, {
      demo: false,
      devices: "gated",
      gateReason: reason,
      locale,
      handlers: createDeviceHandlers(served(), []),
    });
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());
    if (signIn) expect(screen.getByRole("link", { name: signIn }).getAttribute("href")).toBe("/login");
    else expect(screen.queryByRole("link", { name: /Sign in|Đăng nhập/ })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});
