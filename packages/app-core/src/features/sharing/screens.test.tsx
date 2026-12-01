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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import ControlModes from "../../screens/control-modes";
import Devices from "../../screens/devices";
import Members from "../../screens/members";
import PartnerInvite from "../../screens/partner-invite";
import Shared from "../../screens/shared";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";

interface SetupOptions {
  demo?: boolean;
  platform?: Platform;
  locale?: Locale;
  devices?: Availability;
  /** Session user id; the demo samples make demo-duy an owner and demo-binh a plain member. */
  user?: string;
  /** Route pattern and the URL to open, for screens that read params. */
  path?: string;
  url?: string;
}

function setup(Screen: ComponentType, opts: SetupOptions = {}) {
  const { demo = true, platform = "desktop", locale = "en", devices = "dark", user = "demo-duy", path = "*", url = "/" } = opts;
  useSession.getState().setSession({ id: user, name: user }, { id: "demo-ws", name: "Nhà Sách Mây" });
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
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path={path} element={<Screen />} />
        </Routes>
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { request };
}

/** The element an aria-describedby attribute points at. */
function description(el: HTMLElement): string {
  const id = el.getAttribute("aria-describedby");
  return (id && document.getElementById(id)?.textContent) || "";
}

const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(cleanup);

describe("Devices", () => {
  it("lists demo devices read-only and shows the consent prompt only as a marked specimen", async () => {
    setup(Devices);
    expect(await screen.findByText("1 active grant")).toBeTruthy();
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.getByText("limited")).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: "Enrol this device" })) expect(disabled(b)).toBe(true);
    const specimen = screen.getByRole("region", { name: "Permission request preview" });
    expect(within(specimen).getByText("Preview · not the real prompt")).toBeTruthy();
    expect(within(specimen).queryByText(/Dewee · on this computer/)).toBeNull();
    for (const name of ["Allow 15 min", "Don’t allow"]) {
      const b = within(specimen).getByRole("button", { name });
      expect(disabled(b)).toBe(true);
      expect(description(b)).toMatch(/reference only/);
    }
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
    expect(disabled(takeOver)).toBe(true);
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
    const bar = screen.getByRole("region", { name: "Điều khiển Computer Use" });
    expect(within(bar).getByText("Điều khiển thiết bị đang tắt trong bản này")).toBeTruthy();
  });
});

describe("Control modes", () => {
  it("never uses role=img for the isolated desktop view and keeps actions disabled", () => {
    setup(ControlModes);
    expect(document.querySelector("[role=img]")).toBeNull();
    expect(screen.getByText("Live view appears here · watch only")).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Stop & delete" }))).toBe(true);
  });

  it("marks both Mode B previews as specimens and gives every disabled control a reason", () => {
    setup(ControlModes);
    expect(screen.getAllByText("Preview · not the real prompt")).toHaveLength(2);
    for (const name of ["Not now", "Hand over", "Pause", /^Stop ⌘⇧\.|^Stop Ctrl\+Shift\+\./]) {
      for (const b of screen.getAllByRole("button", { name })) {
        expect(disabled(b)).toBe(true);
        expect(description(b)).not.toBe("");
      }
    }
  });

  it("shows one desktop-only explanation on web and no control indicator", () => {
    setup(ControlModes, { platform: "web" });
    expect(screen.getAllByText("Permission prompts appear only in Dewee Desktop")).toHaveLength(1);
    expect(screen.queryByText("Agent has control")).toBeNull();
  });
});

describe("Members", () => {
  it("protects the last owner and removes a member only after typing the exact name", async () => {
    setup(Members);
    expect(await screen.findByText("last owner")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Role for Duy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More for Trần Thị Bình" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Account e-mail: binh@nhasachmay.example")).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Remove Trần Thị Bình" });
    const input = within(dialog).getByRole("textbox");
    expect(disabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "trần thị bình" } });
    expect(disabled(confirm)).toBe(true);
    // Decomposed input (combining marks) still matches after NFC normalisation.
    fireEvent.change(input, { target: { value: "  Trần Thị Bình  ".normalize("NFD") } });
    expect(disabled(confirm)).toBe(false);
    fireEvent.click(confirm);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Trần Thị Bình (former)")).toBeTruthy();
    expect(screen.getByText("Trần Thị Bình was removed.")).toBeTruthy();
  });

  it("closes the More menu when focus leaves it", async () => {
    setup(Members);
    fireEvent.click(await screen.findByRole("button", { name: "More for Trần Thị Bình" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Invite people" }).focus());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("returns focus to the More button when the remove dialog is dismissed", async () => {
    setup(Members);
    const more = await screen.findByRole("button", { name: "More for Trần Thị Bình" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("asks for confirmation before a role change", async () => {
    setup(Members);
    fireEvent.change(await screen.findByRole("combobox", { name: "Role for Nguyễn Văn An" }), { target: { value: "member" } });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Nguyễn Văn An will become Member in Nhà Sách Mây.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("combobox", { name: "Role for Nguyễn Văn An" }) as HTMLSelectElement).value).toBe("admin");
  });

  it("is read-only for a plain member", async () => {
    setup(Members, { user: "demo-binh" });
    expect(await screen.findByText("You can see members, but only owners and admins can change them.")).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Invite people" }))).toBe(true);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^More for/ })).toBeNull();
  });

  it("explains members are unavailable outside demo", () => {
    setup(Members, { demo: false });
    expect(screen.getByText("Members aren’t available here yet")).toBeTruthy();
  });
});

describe("Shared room", () => {
  it("shows the approval policy read-only and ends sharing only with the exact room name", async () => {
    setup(Shared);
    const end = await screen.findByRole("button", { name: "End sharing" });
    for (const r of screen.getAllByRole("radio")) expect(r.matches(":disabled")).toBe(true);
    fireEvent.click(end);
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "End sharing" });
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Giao-Nhận-Chung" } });
    expect(disabled(confirm)).toBe(true);
    fireEvent.change(input, { target: { value: "giao-nhận-chung".normalize("NFD") } });
    expect(disabled(confirm)).toBe(false);
    act(() => (confirm as HTMLButtonElement).click());
    expect(screen.getByText("sharing ended")).toBeTruthy();
  });

  it("offers ending sharing only to owners and admins", async () => {
    setup(Shared, { user: "demo-binh" });
    const end = await screen.findByRole("button", { name: "End sharing" });
    expect(disabled(end)).toBe(true);
    expect(description(end)).toMatch(/Only workspace owners and admins/);
  });

  it("opens the room named in the URL and refuses any other id", async () => {
    setup(Shared, { path: "/shared/:roomId?", url: "/shared/demo-room-giao-nhan" });
    expect(await screen.findByRole("heading", { name: "# giao-nhận-chung" })).toBeTruthy();
    cleanup();
    setup(Shared, { path: "/shared/:roomId?", url: "/shared/some-other-room" });
    expect(await screen.findByRole("heading", { name: "This shared room isn’t here" })).toBeTruthy();
    expect(screen.queryByText(/giao-nhận-chung/)).toBeNull();
  });

  it("explains shared rooms are unavailable outside demo", () => {
    setup(Shared, { demo: false });
    expect(screen.getAllByText("Shared rooms aren’t available here yet").length).toBeGreaterThan(0);
  });
});

describe("Partner invite", () => {
  it("finds a verified partner and leaves the request pending in demo", async () => {
    setup(PartnerInvite);
    expect(await screen.findByText(/In this demo, try “giaonhanmau”/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Partner workspace" }), { target: { value: "GiaoNhanMau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(screen.getByText("verified domain giaonhanmau.example")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(document.activeElement?.textContent).toContain("They can");
    fireEvent.click(screen.getByRole("button", { name: "Send request to their owner" }));
    expect(screen.getByText("waiting for their owner")).toBeTruthy();
    expect(document.activeElement?.textContent).toContain("Request sent to Giao Nhận Mẫu");
  });

  it("forgets a found partner when the handle is edited", async () => {
    setup(PartnerInvite);
    await screen.findByText(/In this demo, try/);
    const input = screen.getByRole("textbox", { name: "Partner workspace" });
    fireEvent.change(input, { target: { value: "giaonhanmau" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(false);
    fireEvent.change(input, { target: { value: "bad handle" } });
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });

  it("is view-only for a plain member", async () => {
    setup(PartnerInvite, { user: "demo-binh" });
    expect(await screen.findByText("View only")).toBeTruthy();
    const find = screen.getByRole("button", { name: "Find" });
    expect(disabled(find)).toBe(true);
    expect(description(find)).toMatch(/Only workspace owners and admins/);
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });

  it("gates lookup and sending outside demo", () => {
    setup(PartnerInvite, { demo: false });
    expect(screen.getByText("Partner invites aren’t available here yet")).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Find" }))).toBe(true);
    expect(disabled(screen.getByRole("button", { name: "Next" }))).toBe(true);
  });
});
