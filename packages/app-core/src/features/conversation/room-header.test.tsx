// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { RoomHeader } from "./room-header";

const LONG = "# phòng-điều-phối-đơn-hàng-miền-nam-và-kho-hồ-chí-minh-ca-đêm-cuối-tuần-2026";

function header(title: string, compact = false) {
  return <RoomHeader title={title} taskCount={1} compact={compact} />;
}

function setup(title: string, compact = false) {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const wrap = (node: ReactNode) => (
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>{node}</MemoryRouter>
    </RuntimeProvider>
  );
  const view = render(wrap(header(title, compact)));
  return { ...view, rerenderTitle: (next: string) => view.rerender(wrap(header(next, compact))) };
}

/** jsdom has no layout: make every element report its text as wider than its box, or not. */
function layout(truncated: boolean) {
  const proto = HTMLElement.prototype;
  Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => (truncated ? 400 : 120) });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => (truncated ? 240 : 120) });
}

const popover = () => document.querySelector(".ovt-pop");

describe("room header title", () => {
  beforeEach(() => {
    document.title = "Dewee Chat";
    layout(true);
  });
  afterEach(() => {
    cleanup();
    delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  });

  it("names the open room in the document title and restores the app title when it closes", () => {
    const view = setup("# ops-đơn-hàng");
    expect(document.title).toBe("# ops-đơn-hàng · Dewee Chat");
    view.rerenderTitle("# kho-hcm");
    expect(document.title).toBe("# kho-hcm · Dewee Chat");
    view.unmount();
    expect(document.title).toBe("Dewee Chat");
  });

  it("keeps the host's own title as the suffix and leaves it alone until a name is known", () => {
    document.title = "Dewee";
    const view = setup("");
    expect(document.title).toBe("Dewee");
    view.rerenderTitle("Supplier quotes");
    expect(document.title).toBe("Supplier quotes · Dewee");
    view.unmount();
    expect(document.title).toBe("Dewee");
  });

  for (const compact of [false, true]) {
    describe(compact ? "compact header" : "wide header", () => {
      it("is one heading whose only focusable part is the name, announced once", () => {
        setup(LONG, compact);
        const heading = screen.getByRole("heading", { level: 1 });
        expect(heading.textContent).toBe(LONG);
        const name = screen.getByRole("button", { name: LONG });
        expect(heading.contains(name)).toBe(true);
        expect(name.hasAttribute("aria-describedby")).toBe(false);
        expect(name.hasAttribute("title")).toBe(false);
        expect(heading.hasAttribute("title")).toBe(false);
      });

      it("shows the full name of a truncated room on keyboard focus and hides it on Escape or blur", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        act(() => name.focus());
        expect(popover()?.textContent).toBe(LONG);
        // The popover repeats the button's own name, so assistive technology skips it.
        expect(popover()?.getAttribute("aria-hidden")).toBe("true");
        expect(screen.getAllByRole("button", { name: LONG })).toHaveLength(1);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(popover()).toBeNull();
        act(() => name.blur());
        act(() => name.focus());
        expect(popover()).not.toBeNull();
        act(() => name.blur());
        expect(popover()).toBeNull();
      });

      it("shows the full name on tap and hides it on a tap elsewhere", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        fireEvent.click(name);
        expect(popover()?.textContent).toBe(LONG);
        fireEvent.pointerDown(document.body);
        expect(popover()).toBeNull();
      });

      it("shows the full name while hovered, and keeps it while the name has focus", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        const hoverArea = name.parentElement as HTMLElement;
        fireEvent.mouseEnter(hoverArea);
        expect(popover()?.textContent).toBe(LONG);
        fireEvent.mouseLeave(hoverArea);
        expect(popover()).toBeNull();
        act(() => name.focus());
        fireEvent.mouseEnter(hoverArea);
        fireEvent.mouseLeave(hoverArea);
        expect(popover()).not.toBeNull();
      });
      it("shows nothing extra for a name that fits", () => {
        layout(false);
        setup("# kho-hcm", compact);
        const name = screen.getByRole("button", { name: "# kho-hcm" });
        act(() => name.focus());
        fireEvent.click(name);
        fireEvent.mouseEnter(name);
        expect(popover()).toBeNull();
      });

      it("drops a popover opened for a previous room", () => {
        const view = setup(LONG, compact);
        fireEvent.click(screen.getByRole("button", { name: LONG }));
        expect(popover()).not.toBeNull();
        view.rerenderTitle("# kho-hcm");
        expect(popover()).toBeNull();
      });
    });
  }

  it("keeps the header actions in one group that may wrap its buttons", () => {
    setup(LONG);
    const tasks = screen.getByRole("link", { name: "Tasks 1" });
    const group = tasks.parentElement;
    expect(group?.classList.contains("cv-head-actions")).toBe(true);
    expect(group?.classList.contains("wrap")).toBe(true);
    expect(group?.querySelectorAll("a, button")).toHaveLength(3);
  });
});
