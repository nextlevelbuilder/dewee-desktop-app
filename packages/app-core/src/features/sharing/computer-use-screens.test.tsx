// @vitest-environment jsdom

import { type ConnectionState, RpcError, translate } from "@dewee/core";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ControlModes from "../../screens/control-modes";
import { controlModesMessages } from "../../screens/control-modes/messages";
import Devices from "../../screens/devices";
import { devicesMessages } from "../../screens/devices/messages";
import { description, isOff, registerScreenTestEnv, setup } from "./screen-test-utils";

registerScreenTestEnv();

describe("Consent copy", () => {
  it("puts the requesting agent's real name into the consent copy", () => {
    const vars = { agent: "Billing Bot" };
    expect(translate(controlModesMessages, "en", "consentTitle", vars)).toBe("Billing Bot asks to control your mouse and keyboard");
    expect(translate(controlModesMessages, "vi", "consentTitle", vars)).toBe("Billing Bot xin điều khiển chuột và bàn phím của bạn");
    expect(translate(devicesMessages, "en", "consentBefore", vars)).toBe("Billing Bot wants to");
    expect(translate(devicesMessages, "vi", "consentBefore", vars)).toBe("Billing Bot muốn");
  });
});

describe("Devices", () => {
  it("lists demo devices read-only and shows the consent prompt only as a marked specimen", async () => {
    setup(Devices);
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.getByText("limited")).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: "Enrol this device" })) expect(isOff(b)).toBe(true);
    for (const b of screen.getAllByRole("button", { name: /^Grants for / })) expect(isOff(b)).toBe(true);
    const specimen = screen.getByRole("region", { name: "Permission request preview" });
    expect(within(specimen).getByText("Preview · not the real prompt")).toBeTruthy();
    expect(within(specimen).queryByText(/Dewee · on this computer/)).toBeNull();
    for (const name of ["Allow 15 min", "Don’t allow"]) {
      const b = within(specimen).getByRole("button", { name });
      expect(isOff(b)).toBe(true);
      expect(description(b)).toMatch(/reference only/);
    }
    const watchOnly = within(specimen).getByRole("checkbox");
    expect(isOff(watchOnly)).toBe(true);
    fireEvent.click(watchOnly);
    expect((watchOnly as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("[role=img]")).toBeNull();
  });

  it("states only what this build knows, even next to a device with an active grant", async () => {
    setup(Devices);
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    const bar = screen.getByRole("region", { name: "Computer Use control" });
    expect(within(bar).getByText("Device control is off in this build")).toBeTruthy();
    const claims = /nothing is running|no agent|not using|nobody|is idle/i;
    expect(bar.textContent).not.toMatch(claims);
    fireEvent.click(within(bar).getByRole("button", { name: /Stop now/ }));
    expect(await within(bar).findByText("This preview has no control session to stop. Device grants are not changed.")).toBeTruthy();
    expect(bar.textContent).not.toMatch(claims);
    const takeOver = within(bar).getByRole("button", { name: "Take over" });
    expect(isOff(takeOver)).toBe(true);
  });

  it("announces every stop press again, including the shortcut", async () => {
    setup(Devices);
    const status = within(screen.getByRole("region", { name: "Computer Use control" })).getByRole("status");
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(await within(status).findByText(/no control session to stop/)).toBeTruthy();
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(status.textContent).toBe("");
    expect(await within(status).findByText(/no control session to stop/)).toBeTruthy();
  });

  it("links modes B and C to the control-modes board at its design route", () => {
    setup(Devices);
    const modes = screen.getByRole("navigation", { name: "Computer Use modes" });
    const hrefs = within(modes)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/devices/modes", "/devices/modes"]);
  });

  it("explains that consent is desktop-only on web", () => {
    setup(Devices, { platform: "web" });
    expect(screen.getByText("Permission prompts appear only in Dewee Desktop")).toBeTruthy();
    expect(screen.queryByText("Allow 15 min")).toBeNull();
  });

  it("explains an unreadable live response once, without an empty list or a pointless retry", async () => {
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      handlers: { "browser.device.list": () => ({ items: [{ id: "a", name: "A" }] }) },
    });
    expect(await screen.findByText("This app can’t read your device list")).toBeTruthy();
    expect(screen.queryByText(/No devices enrolled/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  /** Opens a live Devices screen whose list request always fails with `error`. */
  const failWith = (error: Error, connection?: ConnectionState) =>
    setup(Devices, {
      demo: false,
      devices: "live",
      url: "/devices",
      ...(connection ? { connection } : {}),
      handlers: {
        "browser.device.list": () => {
          throw error;
        },
      },
    });
  const rpc = (code: string, retryable?: boolean) =>
    new RpcError({ code, message: code, ...(retryable === undefined ? {} : { retryable }) });
  // TanStack Query's first automatic retry waits about a second.
  const AFTER_RETRY = { timeout: 4000 };

  it("sends a missing session to sign in again instead of showing a denial", async () => {
    const { request } = failWith(rpc("UNAUTHENTICATED"));
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" }).getAttribute("href")).toBe("/login");
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reads an ambiguous refusal on a signed-out transport as an expired session", async () => {
    const { request } = failWith(rpc("UNAUTHORIZED"), "signed-out");
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("gives a lost membership its own message", async () => {
    const { request } = failWith(rpc("TENANT_ACCESS_REVOKED"));
    expect(await screen.findByText("You’re no longer a member of this workspace")).toBeTruthy();
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("shows an access-denied state without a retry, including an ambiguous refusal on a live connection", async () => {
    for (const code of ["PERMISSION_DENIED", "UNAUTHORIZED"]) {
      const { request } = failWith(rpc(code));
      expect(await screen.findByText("You don’t have access to devices here")).toBeTruthy();
      expect(screen.queryByText("Your session has expired")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("does not offer a retry when the device list is not found", async () => {
    const { request } = failWith(rpc("NOT_FOUND"));
    expect(await screen.findByText("Couldn’t load your devices")).toBeTruthy();
    expect(screen.getByText(/trying again won’t change that/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retries a rate-limited read once, then offers Try again", async () => {
    const { request } = failWith(rpc("RATE_LIMITED", true));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText("Check your connection and try again. Nothing changed on any device.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retries an unavailable server once, then offers Try again", async () => {
    const { request } = failWith(rpc("UNAVAILABLE"));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText("Check your connection and try again. Nothing changed on any device.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not retry an unavailable server that says retrying will not help", async () => {
    const { request } = failWith(rpc("UNAVAILABLE", false));
    expect(await screen.findByText("Couldn’t load your devices")).toBeTruthy();
    expect(screen.getByText(/trying again won’t change that/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("points at the connection when no server answer arrived", async () => {
    failWith(new Error("network"));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText("Check your connection and try again. Nothing changed on any device.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says when some devices could not be shown", async () => {
    setup(Devices, {
      demo: false,
      devices: "live",
      handlers: { "browser.device.list": () => ({ devices: [{ id: "a", name: "Front desk", online: true }, { id: "b" }] }) },
    });
    expect(await screen.findByText("Front desk")).toBeTruthy();
    expect(screen.getByText("1 device couldn’t be shown because its details were unreadable.")).toBeTruthy();
  });

  it("makes no device request in a dark build without demo", () => {
    const { request } = setup(Devices, { demo: false });
    expect(screen.getByText("Devices are not listed in this build")).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it("renders Vietnamese with diacritics", () => {
    setup(Devices, { locale: "vi" });
    const bar = screen.getByRole("region", { name: "Điều khiển Computer Use" });
    expect(within(bar).getByText("Điều khiển thiết bị đang tắt trong bản này")).toBeTruthy();
  });

  it("names no agent in the static permission preview, in English and Vietnamese", () => {
    setup(Devices, { demo: false });
    const specimen = screen.getByRole("region", { name: "Permission request preview" });
    expect(specimen.textContent).toContain("An agent wants to fill a form in Chrome");
    expect(document.body.textContent).not.toContain("Super Agent");
    cleanup();
    setup(Devices, { demo: false, locale: "vi" });
    const vi = screen.getByRole("region", { name: "Xem trước yêu cầu cấp quyền" });
    expect(vi.textContent).toContain("Một agent muốn điền biểu mẫu trong Chrome");
  });
});

describe("Control modes", () => {
  it("never uses role=img for the isolated desktop view and keeps actions disabled", () => {
    setup(ControlModes);
    expect(document.querySelector("[role=img]")).toBeNull();
    expect(screen.getByText("Live view appears here · watch only")).toBeTruthy();
    expect(isOff(screen.getByRole("button", { name: "Stop & delete" }))).toBe(true);
  });

  it("marks both Mode B previews as specimens and gives every disabled control a reason", () => {
    setup(ControlModes);
    expect(screen.getAllByText("Preview · not the real prompt")).toHaveLength(2);
    for (const name of ["Not now", "Hand over", "Pause", /^Stop ⌘⇧\.|^Stop Ctrl\+Shift\+\./]) {
      for (const b of screen.getAllByRole("button", { name })) {
        expect(isOff(b)).toBe(true);
      }
    }
  });

  it("names no agent in the static hand-over preview, in English and Vietnamese", () => {
    setup(ControlModes, { demo: false });
    expect(screen.getByText("An agent asks to control your mouse and keyboard")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Super Agent");
    cleanup();
    setup(ControlModes, { demo: false, locale: "vi" });
    expect(screen.getByText("Một agent xin điều khiển chuột và bàn phím của bạn")).toBeTruthy();
  });

  it("shows one desktop-only explanation on web and no control indicator", () => {
    setup(ControlModes, { platform: "web" });
    expect(screen.getAllByText("Permission prompts appear only in Dewee Desktop")).toHaveLength(1);
    expect(screen.queryByText("Agent has control")).toBeNull();
  });
});
