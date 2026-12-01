// @vitest-environment jsdom
import {
  type Availability,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type Locale,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import ControlModes from "../../screens/control-modes";
import Devices from "../../screens/devices";
import Members from "../../screens/members";
import PartnerInvite from "../../screens/partner-invite";
import Shared from "../../screens/shared";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";

function setup(Screen: ComponentType, opts: { demo?: boolean; platform?: Platform; locale?: Locale; devices?: Availability } = {}) {
  const { demo = true, platform = "desktop", locale = "en", devices = "dark" } = opts;
  const transport: Transport = createFixtureTransport(demo ? demoHandlers : {});
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform,
    demo,
    transport,
    capabilities: createCapabilities({ ...DEMO_CAPABILITIES, devices }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <Screen />
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { request };
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  useSession.getState().setSession({ id: "demo-duy", name: "Duy" }, { id: "demo-ws", name: "Nhà Sách Mây" });
});
afterEach(cleanup);

describe("Devices", () => {
  it("lists demo devices read-only and previews the trusted consent prompt on desktop", async () => {
    setup(Devices);
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.getByText("limited")).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: "Enrol this device" })) expect((b as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Shown by the desktop app in a separate trusted window")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("[role=img]")).toBeNull();
  });

  it("keeps stop available and reports that nothing is running", () => {
    setup(Devices);
    fireEvent.click(screen.getByRole("button", { name: /Stop now/ }));
    expect(screen.getByText("Nothing is running, so there was nothing to stop.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Take over" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("answers the stop shortcut", () => {
    setup(Devices);
    fireEvent.keyDown(window, { code: "Period", ctrlKey: true, shiftKey: true });
    expect(screen.getByText("Nothing is running, so there was nothing to stop.")).toBeTruthy();
  });

  it("explains that consent is desktop-only on web", () => {
    setup(Devices, { platform: "web" });
    expect(screen.getByText("Permission prompts appear only in Dewee Desktop")).toBeTruthy();
    expect(screen.queryByText("Allow 15 min")).toBeNull();
  });

  it("makes no device request in a dark build without demo", () => {
    const { request } = setup(Devices, { demo: false });
    expect(screen.getByText("Devices are not listed in this build")).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it("renders Vietnamese with diacritics", () => {
    setup(Devices, { locale: "vi" });
    expect(screen.getByText("Điều khiển thiết bị đang tắt trong bản này")).toBeTruthy();
  });
});

describe("Control modes", () => {
  it("never uses role=img for the isolated desktop view and keeps actions disabled", () => {
    setup(ControlModes);
    expect(document.querySelector("[role=img]")).toBeNull();
    expect(screen.getByText("Live view appears here · watch only")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Stop & delete" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Members", () => {
  it("protects the last owner and removes a member only after typing the exact name", () => {
    setup(Members);
    expect(screen.getByText("last owner")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Role for Duy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More for Trần Thị Bình" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace…" }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Remove Trần Thị Bình" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "trần thị bình" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Trần Thị Bình (former)")).toBeTruthy();
  });

  it("asks for confirmation before a role change", () => {
    setup(Members);
    fireEvent.change(screen.getByRole("combobox", { name: "Role for Nguyễn Văn An" }), { target: { value: "member" } });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Nguyễn Văn An will become Member in Nhà Sách Mây.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("combobox", { name: "Role for Nguyễn Văn An" }) as HTMLSelectElement).value).toBe("admin");
  });

  it("explains members are unavailable outside demo", () => {
    setup(Members, { demo: false });
    expect(screen.getByText("Members aren’t available here yet")).toBeTruthy();
  });
});

describe("Shared room", () => {
  it("shows the approval policy read-only and ends sharing only with the exact room name", () => {
    setup(Shared);
    for (const r of screen.getAllByRole("radio")) expect(r.matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "End sharing" }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "End sharing" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "giao-nhận-chung" } });
    act(() => confirm.click());
    expect(screen.getByText("sharing ended")).toBeTruthy();
  });
});

describe("Partner invite", () => {
  it("finds a verified partner and leaves the request pending in demo", () => {
    setup(PartnerInvite);
    fireEvent.change(screen.getByRole("textbox", { name: "Partner workspace" }), { target: { value: "GiaoNhanMau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(screen.getByText("verified domain giaonhanmau.example")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Send request to their owner" }));
    expect(screen.getByText("waiting for their owner")).toBeTruthy();
  });

  it("forgets a found partner when the handle is edited", () => {
    setup(PartnerInvite);
    const input = screen.getByRole("textbox", { name: "Partner workspace" });
    fireEvent.change(input, { target: { value: "giaonhanmau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "bad handle" } });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("gates lookup and sending outside demo", () => {
    setup(PartnerInvite, { demo: false });
    expect(screen.getByText("Partner invites aren’t available here yet")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Find" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
