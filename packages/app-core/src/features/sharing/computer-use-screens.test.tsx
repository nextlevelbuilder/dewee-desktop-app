// @vitest-environment jsdom

import { type ConnectionState, RpcError, translate } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import ControlModes from "../../screens/control-modes";
import { controlModesMessages } from "../../screens/control-modes/messages";
import Devices from "../../screens/devices";
import { devicesMessages } from "../../screens/devices/messages";
import { onMac } from "../../shell/shortcut-platform.test-utils";
import { description, isOff, registerScreenTestEnv, setup } from "./screen-test-utils";

registerScreenTestEnv();

/** A stand-in sign-in page that shows where it was asked to return. */
function LoginProbe() {
  const from = (useLocation().state as { from?: string } | null)?.from;
  return <p>Login page, return to {from ?? "nowhere"}</p>;
}

/** The Devices screen, or the stand-in sign-in page once it navigates there. */
function DevicesOrLogin() {
  return useLocation().pathname === "/login" ? <LoginProbe /> : <Devices />;
}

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
    setup(Devices, { capabilities: { "device-grants": "demo" } });
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.getByText("limited")).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: "Enrol this device" })) expect(isOff(b)).toBe(true);
    // Each device's Grants button moves focus to its group once the grants section lists it.
    const heading = await screen.findByRole("heading", { level: 3, name: "Duy’s MacBook" });
    const grants = screen.getByRole("button", { name: "Grants for Duy’s MacBook" });
    expect(isOff(grants)).toBe(false);
    fireEvent.click(grants);
    expect(document.activeElement).toBe(heading);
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

  it("announces every Stop press again", async () => {
    setup(Devices);
    const bar = screen.getByRole("region", { name: "Computer Use control" });
    const status = within(bar).getByRole("status");
    const stop = within(bar).getByRole("button", { name: /^Stop now/ });
    fireEvent.click(stop);
    expect(await within(status).findByText(/no control session to stop/)).toBeTruthy();
    fireEvent.click(stop);
    expect(status.textContent).toBe("");
    expect(await within(status).findByText(/no control session to stop/)).toBeTruthy();
  });

  it.each([
    { name: "Windows, Linux and the web", mac: false, aria: "Control+Shift+.", label: "Ctrl+Shift+.", spoken: "Shortcut Ctrl+Shift+." },
    { name: "macOS", mac: true, aria: "Meta+Shift+.", label: "⇧⌘.", spoken: "Shortcut Shift+Command+." },
  ])("labels the Stop button's shortcut on $name", ({ mac, aria, label, spoken }) => {
    if (mac) onMac();
    setup(Devices);
    const stop = within(screen.getByRole("region", { name: "Computer Use control" })).getByRole("button", { name: /^Stop now/ });
    expect(stop.getAttribute("aria-keyshortcuts")).toBe(aria);
    expect(stop.querySelector('.mono[aria-hidden="true"]')?.textContent).toBe(label);
    expect(stop.querySelector(".sr")?.textContent).toBe(spoken);
  });

  it("leaves the stop shortcut to the app's stop lane, so one press is answered once", async () => {
    setup(Devices, { stopLane: true });
    const bar = screen.getByRole("region", { name: "Computer Use control" });
    const stop = within(bar).getByRole("button", { name: /^Stop now/ });
    expect(stop.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+.");
    expect(stop.textContent).toContain("Ctrl+Shift+.");
    fireEvent.keyDown(window, { key: ">", code: "Period", ctrlKey: true, shiftKey: true });
    expect(await screen.findByText("Nothing is running, so there was nothing to stop.")).toBeTruthy();
    // The bar announces a press on the next frame; let that frame and its render happen.
    await act(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))));
    expect(within(bar).getByRole("status").textContent).toBe("");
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

  /** Opens a live Devices screen (or `screen`) whose list request always fails with `error`. */
  const failWith = (error: Error, opts: { connection?: ConnectionState; url?: string; screen?: ComponentType } = {}) =>
    setup(opts.screen ?? Devices, {
      demo: false,
      devices: "live",
      url: opts.url ?? "/devices",
      ...(opts.connection ? { connection: opts.connection } : {}),
      handlers: {
        "browser.device.list": () => {
          throw error;
        },
      },
    });
  const rpc = (code: string, retryable?: boolean, retryAfterMs?: number) => new RpcError({ code, message: code, retryable, retryAfterMs });
  // TanStack Query's first automatic retry waits about a second.
  const AFTER_RETRY = { timeout: 4000 };
  /** Only for a read that got no server answer. */
  const CONNECTION = "Check your connection and try again. Nothing changed on any device.";
  /** For a server that answered and said asking again may help. */
  const ANSWERED = "Dewee couldn’t list your devices just now. Nothing changed on any device; try again in a moment.";
  const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent;

  it("sends a missing session to sign in again instead of showing a denial", async () => {
    const { request } = failWith(rpc("UNAUTHENTICATED"));
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" }).getAttribute("href")).toBe("/login");
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns from sign-in to the same path, query and hash", async () => {
    failWith(rpc("UNAUTHENTICATED"), { screen: DevicesOrLogin, url: "/devices?view=list#grants" });
    fireEvent.click(await screen.findByRole("link", { name: "Sign in again" }));
    expect(await screen.findByText("Login page, return to /devices?view=list#grants")).toBeTruthy();
  });

  it("gives sign-in no return path that is not a safe app path", async () => {
    failWith(rpc("UNAUTHENTICATED"), { screen: DevicesOrLogin, url: "/devices?next=//evil.example" });
    fireEvent.click(await screen.findByRole("link", { name: "Sign in again" }));
    expect(await screen.findByText("Login page, return to nowhere")).toBeTruthy();
  });

  it("reads an ambiguous refusal on a signed-out transport as an expired session", async () => {
    const { request } = failWith(rpc("UNAUTHORIZED"), { connection: "signed-out" });
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(screen.queryByText("You don’t have access to devices here")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("never retries an expired session automatically, even when the server flags it retryable", async () => {
    let { request } = failWith(rpc("IDENTITY_REQUIRED", true));
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(1);
    cleanup();
    // The same flagged refusal is retried on a live connection, where it is a denial...
    ({ request } = failWith(rpc("UNAUTHORIZED", true)));
    expect(await screen.findByText("You don’t have access to devices here", {}, AFTER_RETRY)).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
    cleanup();
    // ...but not once the transport is signed out, where it is an expired session.
    ({ request } = failWith(rpc("UNAUTHORIZED", true), { connection: "signed-out" }));
    expect(await screen.findByText("Your session has expired")).toBeTruthy();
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

  it("retries a server-side failure (INTERNAL) once, then offers Try again", async () => {
    const { request } = failWith(rpc("INTERNAL"));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.queryByText(/trying again won’t change that/)).toBeNull();
    // The server answered, so the words do not blame the connection.
    expect(screen.getByText(ANSWERED)).toBeTruthy();
    expect(screen.queryByText(CONNECTION)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps an INTERNAL the server flags as not retryable final", async () => {
    const { request } = failWith(rpc("INTERNAL", false));
    expect(await screen.findByText(/trying again won’t change that/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retries a rate-limited read once, then offers Try again", async () => {
    const { request } = failWith(rpc("RATE_LIMITED", true));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText(ANSWERED)).toBeTruthy();
    expect(screen.queryByText(CONNECTION)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("leaves a long server-requested wait to the person: no automatic retry, and Try again counts down", async () => {
    const { request } = failWith(rpc("RATE_LIMITED", true, 30_000));
    const button = await screen.findByRole("button", { name: "Try again" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(reasonOf(button)).toMatch(/^You can try again in (30|29) s\.$/);
    fireEvent.click(button);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retries an unavailable server once, then offers Try again", async () => {
    const { request } = failWith(rpc("UNAVAILABLE"));
    expect(await screen.findByText("Couldn’t load your devices", {}, AFTER_RETRY)).toBeTruthy();
    expect(screen.getByText(ANSWERED)).toBeTruthy();
    expect(screen.queryByText(CONNECTION)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("sends one request per Try again and keeps focus on the same button while it runs", async () => {
    let calls = 0;
    let fail: (() => void) | undefined;
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      url: "/devices",
      handlers: {
        "browser.device.list": () => {
          calls += 1;
          if (calls <= 2) throw rpc("UNAVAILABLE");
          return new Promise((_, reject) => {
            fail = () => reject(rpc("UNAVAILABLE"));
          });
        },
      },
    });
    const button = await screen.findByRole("button", { name: "Try again" }, AFTER_RETRY);
    expect(request).toHaveBeenCalledTimes(2);
    button.focus();
    fireEvent.click(button);
    // In flight: the same button stays, focused and inert, with its reason.
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(reasonOf(button)).toBe("Trying again…");
    expect(request).toHaveBeenCalledTimes(3);
    fail?.();
    // Failed again: still the same focused button, ready again, with no automatic retry.
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(request).toHaveBeenCalledTimes(3);
  }, 10_000);

  it("shows the devices once a Try again succeeds, with the notice gone", async () => {
    let calls = 0;
    const { request } = setup(Devices, {
      demo: false,
      devices: "live",
      url: "/devices",
      handlers: {
        "browser.device.list": () => {
          calls += 1;
          if (calls <= 2) throw rpc("UNAVAILABLE");
          return { devices: [{ id: "a", name: "Front desk", online: true }] };
        },
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }, AFTER_RETRY));
    expect(await screen.findByText("Front desk")).toBeTruthy();
    expect(screen.queryByText("Couldn’t load your devices")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The grants read follows the device list; this transport has none to serve.
    expect(request.mock.calls.filter(([method]) => method === "browser.device.list")).toHaveLength(3);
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
    expect(screen.getByText(CONNECTION)).toBeTruthy();
    expect(screen.queryByText(ANSWERED)).toBeNull();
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
