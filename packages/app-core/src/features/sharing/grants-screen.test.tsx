// @vitest-environment jsdom

import { type CapabilityMap, type ClientMethod, type FixtureHandler, NoAnswerError, RpcError } from "@dewee/core";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import Devices from "../../screens/devices";
import { createGrantHandlers, demoGrantRows, demoHandlers } from "./demo";
import { isOff, registerScreenTestEnv, setup } from "./screen-test-utils";

registerScreenTestEnv();

const LIVE_SWITCH: CapabilityMap = { "desktop-grants": "live" };
/** The proposed grants routes, as a server that reports them would. */
const GRANT_ROUTES: CapabilityMap = { "device-grants": "live" };
// TanStack Query's first automatic retry waits about a second.
const AFTER_RETRY = { timeout: 4000 };

/** A live Devices screen with the demo devices and these grant handlers. */
function open(opts: { grants?: Partial<Record<ClientMethod, FixtureHandler>>; capabilities?: CapabilityMap; locale?: "en" | "vi" } = {}) {
  return setup(Devices, {
    demo: false,
    devices: "live",
    locale: opts.locale,
    capabilities: { ...GRANT_ROUTES, ...opts.capabilities },
    handlers: { "browser.device.list": demoHandlers["browser.device.list"], ...(opts.grants ?? createGrantHandlers()) },
  });
}

const group = (name: string) => screen.getByRole("region", { name });
const revokeCalls = (request: ReturnType<typeof open>["request"]) =>
  request.mock.calls.filter(([method]) => method === "devices.grants.revoke").map(([, params]) => params as Record<string, unknown>);

describe("Device grants", () => {
  it("lists browser and desktop grants per device, with state, expiry and agents", async () => {
    open({ capabilities: LIVE_SWITCH });
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    expect(within(mac).getByText("Sales Assistant")).toBeTruthy();
    expect(within(mac).getByText("Read and act on pages on shop.example, orders.example · one tab only")).toBeTruthy();
    expect(within(mac).getByText("Ops Agent")).toBeTruthy();
    expect(within(mac).getByText("Watch the app com.example.Ledger, in the background")).toBeTruthy();
    expect(within(mac).getByText("Allowed: see the screen, list windows")).toBeTruthy();
    expect(within(mac).getAllByText("Active")).toHaveLength(2);
    expect(within(mac).getAllByText(/^Expires \d\d\/\d\d \d\d:\d\d$/)).toHaveLength(2);
    const win = group("Máy kho Thủ Đức");
    expect(within(win).getByText("Sales Assistant, Stock Checker")).toBeTruthy();
    expect(within(win).getByText("Expired")).toBeTruthy();
    expect(within(win).getByText("Revoked")).toBeTruthy();
    expect(within(win).getByText("Desktop")).toBeTruthy();
    // Two malformed browser rows are counted, never shown.
    expect(screen.getByText("2 grants couldn’t be shown because their details were unreadable.")).toBeTruthy();
    // No raw ids reach the screen.
    expect(document.body.textContent).not.toMatch(/demo-grant|demo-cu-session|demo-agent/);
  });

  it("groups a grant on a device the list does not name under an unknown device", async () => {
    const rows = [{ ...demoGrantRows()[0], id: "g-orphan", device_id: "not-listed" }];
    open({ grants: createGrantHandlers(rows) });
    const unknown = await screen.findByRole("region", { name: "Unknown device" });
    expect(within(unknown).getByText("Sales Assistant")).toBeTruthy();
  });

  it.each<[string, CapabilityMap | undefined]>([
    ["missing (dark)", undefined],
    ["off", { "desktop-grants": "gated" }],
  ])("hides desktop grants while the Computer Use switch is %s", async (_case, capabilities) => {
    const rows = [...demoGrantRows(), { kind: "desktop", id: "bad-desktop", device_id: "demo-dev-mac" }];
    open({ capabilities, grants: createGrantHandlers(rows) });
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    expect(within(mac).getByText("Sales Assistant")).toBeTruthy();
    expect(screen.queryByText("Desktop")).toBeNull();
    expect(screen.queryByText("Ops Agent")).toBeNull();
    expect(screen.queryByText(/com\.example\.Ledger/)).toBeNull();
    // The malformed desktop row is not counted either, so nothing hints at desktop grants.
    expect(screen.getByText("2 grants couldn’t be shown because their details were unreadable.")).toBeTruthy();
  });

  it("localises the scope in Vietnamese and never shows the English summary there", async () => {
    open({ capabilities: LIVE_SWITCH, locale: "vi" });
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    expect(within(mac).getByText("Đọc và thao tác trên trang trên shop.example, orders.example · chỉ một tab")).toBeTruthy();
    expect(within(mac).getByText("Xem ứng dụng com.example.Ledger, ở chế độ nền")).toBeTruthy();
    expect(within(mac).getAllByText("Đang hiệu lực")).toHaveLength(2);
    const linux = group("Laptop kế toán");
    expect(within(linux).getByText("Phiên bản ứng dụng này chưa mô tả được quyền này.")).toBeTruthy();
    for (const row of demoGrantRows()) expect(document.body.textContent).not.toContain(String(row.scope_summary ?? "\u0000"));
  });

  it("shows another kind read-only, with a reason, and never offers to revoke it", async () => {
    const { request } = open();
    const linux = await screen.findByRole("region", { name: "Laptop kế toán" });
    expect(within(linux).getByText("Other access")).toBeTruthy();
    expect(within(linux).getByText("Print to the office printer")).toBeTruthy();
    const revoke = within(linux).getByRole("button", { name: /^Revoke / });
    expect(isOff(revoke)).toBe(true);
    expect(within(linux).getByText("This version of the app can’t change this kind of access.")).toBeTruthy();
    fireEvent.click(revoke);
    expect(screen.queryByRole("dialog")).toBeNull();
    // An expired grant is off too.
    const expired = within(group("Máy kho Thủ Đức")).getByRole("button", {
      name: "Revoke Sales Assistant, Stock Checker’s access on Máy kho Thủ Đức",
    });
    expect(isOff(expired)).toBe(true);
    expect(revokeCalls(request)).toHaveLength(0);
  });

  it("revokes after a named confirmation, sending an idempotency key, and reads the list again", async () => {
    const { request } = open();
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    fireEvent.click(within(mac).getByRole("button", { name: "Revoke Sales Assistant’s access on Duy’s MacBook" }));
    const dialog = screen.getByRole("dialog", { name: "Revoke access?" });
    expect(within(dialog).getByText(/Sales Assistant will lose this access on Duy’s MacBook: Read and act on pages/)).toBeTruthy();
    expect(within(dialog).getByText("The device stays enrolled, and other access is not changed.")).toBeTruthy();
    expect(revokeCalls(request)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    expect(await within(dialog).findByText("This access has ended. The device stays enrolled.")).toBeTruthy();
    const [params] = revokeCalls(request);
    expect(params?.grantId).toBe("demo-grant-b1");
    expect(params?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(within(group("Duy’s MacBook")).getByText("Revoked")).toBeTruthy());
    expect(isOff(within(group("Duy’s MacBook")).getByRole("button", { name: /^Revoke Sales Assistant/ }))).toBe(true);
  });

  it("says a clipboard grant is about the clipboard, in the list and in the confirmation", async () => {
    const row = { ...demoGrantRows()[1], resource: "desktop:demo-dev-mac", actions: ["clipboard.read", "clipboard.write"] };
    open({ capabilities: LIVE_SWITCH, grants: createGrantHandlers([{ ...row, mode: { access: "control", presence: "foreground" } }]) });
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    expect(within(mac).getByText("Read and change the clipboard")).toBeTruthy();
    fireEvent.click(within(mac).getByRole("button", { name: /^Revoke / }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Ops Agent will lose this access on Duy’s MacBook: Read and change the clipboard.")).toBeTruthy();
    for (const el of [mac, dialog]) expect(el.textContent).not.toMatch(/mouse and keyboard|can’t name/);
  });

  it("moves focus to a heading once the revoked grant is gone from the list", async () => {
    // The server lists active grants only, so a revoked one is missing from the next read.
    const handlers = createGrantHandlers(demoGrantRows().slice(0, 2));
    open({
      capabilities: LIVE_SWITCH,
      grants: {
        ...handlers,
        "devices.grants.list": async (p, emit) => {
          const { grants } = (await handlers["devices.grants.list"]!(p, emit)) as { grants: Record<string, unknown>[] };
          return { grants: grants.filter((g) => g.state === "active") };
        },
      },
    });
    const revoke = async (name: string) => {
      const button = await screen.findByRole("button", { name });
      button.focus();
      fireEvent.click(button);
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
      expect(await within(dialog).findByText("Revoked")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("button", { name })).toBeNull();
    };
    await revoke("Revoke Sales Assistant’s access on Duy’s MacBook");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Duy’s MacBook" }));
    // The device's last grant takes its group along.
    await revoke("Revoke Ops Agent’s access on Duy’s MacBook");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Grants" }));
  });

  it("keeps the key for Try again after an unknown outcome, and makes a new one for a new action", async () => {
    const handlers = createGrantHandlers();
    let calls = 0;
    const { request } = open({
      capabilities: LIVE_SWITCH,
      grants: {
        ...handlers,
        "devices.grants.revoke": (params, emit) => {
          calls += 1;
          if (calls === 1) throw new NoAnswerError();
          return handlers["devices.grants.revoke"]!(params, emit);
        },
      },
    });
    const mac = await screen.findByRole("region", { name: "Duy’s MacBook" });
    fireEvent.click(within(mac).getByRole("button", { name: "Revoke Sales Assistant’s access on Duy’s MacBook" }));
    let dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText("Revoked")).toBeTruthy();
    const [first, second] = revokeCalls(request);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    // A new action on another grant sends a new key.
    fireEvent.click(within(group("Duy’s MacBook")).getByRole("button", { name: "Revoke Ops Agent’s access on Duy’s MacBook" }));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    expect(await within(dialog).findByText("Revoked")).toBeTruthy();
    const third = revokeCalls(request)[2];
    expect(third?.grantId).toBe("demo-grant-d1");
    expect(third?.idempotencyKey).not.toBe(first?.idempotencyKey);
  });

  it("offers no Try again on an unknown outcome until the list was read again", async () => {
    const handlers = createGrantHandlers();
    let reads = 0;
    open({
      grants: {
        "devices.grants.list": (p, emit) => {
          reads += 1;
          if (reads > 1) throw new NoAnswerError();
          return handlers["devices.grants.list"]!(p, emit);
        },
        "devices.grants.revoke": () => {
          throw new NoAnswerError();
        },
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Revoke Sales Assistant’s access on Duy’s MacBook" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    // The answer waits for the re-read, which fails (and so does its one automatic retry).
    expect(await within(dialog).findByText("Not confirmed", {}, AFTER_RETRY)).toBeTruthy();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("explains a refused revoke without a retry, and offers one only when the server says it can help", async () => {
    const refuse = (error: RpcError) => ({ ...createGrantHandlers(), "devices.grants.revoke": () => Promise.reject(error) });
    let { request } = open({ grants: refuse(new RpcError({ code: "PERMISSION_DENIED", message: "no" })) });
    fireEvent.click(await screen.findByRole("button", { name: "Revoke Sales Assistant’s access on Duy’s MacBook" }));
    let dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    expect(
      await within(dialog).findByText(/^Nothing was revoked\. Only the person who enrolled this device can revoke access on it/),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(dialog).getByRole("alert")).toBeTruthy();
    expect(revokeCalls(request)).toHaveLength(1);
    cleanup();
    ({ request } = open({ grants: refuse(new RpcError({ code: "UNAVAILABLE", message: "busy", retryable: true })) }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke Sales Assistant’s access on Duy’s MacBook" }));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke access" }));
    expect(
      await within(dialog).findByText("Dewee couldn’t revoke this just now. Nothing was revoked; try again in a moment."),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(revokeCalls(request)).toHaveLength(2));
    const [a, b] = revokeCalls(request);
    expect(b?.idempotencyKey).toBe(a?.idempotencyKey);
  });

  it("says when no access is granted", async () => {
    open({ grants: createGrantHandlers([]) });
    expect(await screen.findByText("No access granted on these devices")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
    // With nothing to show, each device's Grants button stays off.
    for (const b of screen.getAllByRole("button", { name: /^Grants for / })) expect(isOff(b)).toBe(true);
  });

  it("explains a grants read that got no answer, and recovers on Try again", async () => {
    let calls = 0;
    const handlers = createGrantHandlers();
    open({
      grants: {
        ...handlers,
        "devices.grants.list": (p, emit) => {
          calls += 1;
          if (calls <= 2) throw new NoAnswerError();
          return handlers["devices.grants.list"]!(p, emit);
        },
      },
    });
    expect(await screen.findByText("Couldn’t load the access granted on your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText("Check your connection and try again. No access was changed.")).toBeTruthy();
    // The device list above stays.
    expect(screen.getByText("1 active grant")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Duy’s MacBook" })).toBeTruthy();
    expect(screen.queryByText("Couldn’t load the access granted on your devices")).toBeNull();
  });

  it("explains an unreadable grants answer once, without an empty state or a retry", async () => {
    const { request } = open({ grants: { "devices.grants.list": () => ({ items: [] }) } });
    expect(await screen.findByText("This app can’t read the grant list")).toBeTruthy();
    expect(screen.queryByText("No access granted on these devices")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request.mock.calls.filter(([m]) => m === "devices.grants.list")).toHaveLength(1);
  });

  it("asks for no grants when the device list cannot be read", async () => {
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      capabilities: GRANT_ROUTES,
      handlers: {
        "browser.device.list": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "no" });
        },
        ...createGrantHandlers(),
      },
    });
    expect(await screen.findByText("You don’t have access to devices here")).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "devices.grants.list")).toHaveLength(0);
  });

  it.each<[string, CapabilityMap]>([
    ["missing (dark)", {}],
    ["off", { "device-grants": "gated" }],
  ])("asks for no grants and shows none while the grants routes are %s", async (_case, capabilities) => {
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      capabilities: { ...LIVE_SWITCH, ...capabilities },
      handlers: { "browser.device.list": demoHandlers["browser.device.list"], ...createGrantHandlers() },
    });
    // The device list still shows; no grants section, revoke control or error appears.
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Grants" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Duy’s MacBook" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
    expect(screen.queryByText("Couldn’t load the access granted on your devices")).toBeNull();
    expect(request.mock.calls.filter(([m]) => m === "devices.grants.list" || m === "devices.grants.revoke")).toHaveLength(0);
  });
});
