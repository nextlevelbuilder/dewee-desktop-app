// @vitest-environment jsdom

import { RpcError } from "@dewee/core";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ControlModes from "../../screens/control-modes";
import Devices from "../../screens/devices";
import { description, isOff, registerScreenTestEnv, setup } from "./screen-test-utils";

registerScreenTestEnv();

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

  it("sends an expired session to sign in again instead of showing a denial", async () => {
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      url: "/devices",
      handlers: {
        "browser.device.list": () => {
          throw new RpcError({ code: "UNAUTHORIZED", message: "expired" });
        },
      },
    });
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" }).getAttribute("href")).toBe("/login");
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("gives a revoked membership its own message", async () => {
    setup(Devices, {
      demo: false,
      devices: "live",
      handlers: {
        "browser.device.list": () => {
          throw new RpcError({ code: "MEMBERSHIP_REVOKED", message: "revoked" });
        },
      },
    });
    expect(await screen.findByText("You’re no longer a member of this workspace")).toBeTruthy();
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows an access-denied state without a retry", async () => {
    setup(Devices, {
      demo: false,
      devices: "live",
      handlers: {
        "browser.device.list": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "denied" });
        },
      },
    });
    expect(await screen.findByText("You don’t have access to devices here")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers a retry for a plain failure", async () => {
    setup(Devices, {
      demo: false,
      devices: "live",
      handlers: {
        "browser.device.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down" });
        },
      },
    });
    expect(await screen.findByText("Couldn’t load your devices", {}, { timeout: 4000 })).toBeTruthy();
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

  it("shows one desktop-only explanation on web and no control indicator", () => {
    setup(ControlModes, { platform: "web" });
    expect(screen.getAllByText("Permission prompts appear only in Dewee Desktop")).toHaveLength(1);
    expect(screen.queryByText("Agent has control")).toBeNull();
  });
});
