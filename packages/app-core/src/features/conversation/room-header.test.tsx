// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { FindProvider } from "./find-in-conversation";
import { RoomHeader } from "./room-header";

const LONG = "# phòng-điều-phối-đơn-hàng-miền-nam-và-kho-hồ-chí-minh-ca-đêm-cuối-tuần-2026";

function header(title: string, compact = false) {
  return <RoomHeader title={title} taskCount={1} compact={compact} />;
}

/** The header inside a conversation with messages, as `ConversationView` shows it. */
const inConversation = (available: boolean, compact: boolean) => (
  <FindProvider available={available}>{header("# kho", compact)}</FindProvider>
);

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
      <MemoryRouter initialEntries={["/chat/r"]}>
        <Routes>
          <Route path="/chat/r" element={node} />
          <Route path="/tasks" element={<p>Tasks page</p>} />
        </Routes>
      </MemoryRouter>
    </RuntimeProvider>
  );
  const view = render(wrap(header(title, compact)));
  return {
    ...view,
    rerenderTitle: (next: string) => view.rerender(wrap(header(next, compact))),
    show: (node: ReactNode) => view.rerender(wrap(node)),
  };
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
    vi.restoreAllMocks();
    vi.useRealTimers();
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
      it("offers find while there are messages to look in", () => {
        const view = setup("# kho", compact);
        view.show(inConversation(false, compact));
        expect(screen.queryByRole("button", { name: "Find in this conversation" })).toBeNull();
        view.show(inConversation(true, compact));
        const button = screen.getByRole("button", { name: "Find in this conversation" });
        fireEvent.click(button);
        expect(button.getAttribute("aria-expanded")).toBe("true");
      });

      it("is one heading whose only focusable part is the name while it is cut off, announced once", () => {
        setup(LONG, compact);
        const heading = screen.getByRole("heading", { level: 1 });
        expect(heading.textContent).toBe(LONG);
        const name = screen.getByRole("button", { name: LONG });
        expect(heading.contains(name)).toBe(true);
        expect(name.hasAttribute("aria-describedby")).toBe(false);
        expect(name.hasAttribute("title")).toBe(false);
        expect(heading.hasAttribute("title")).toBe(false);
        expect(name.hasAttribute("tabindex")).toBe(false);
      });

      it("takes no tab stop for a name that fits", () => {
        layout(false);
        setup("# kho-hcm", compact);
        expect(screen.getByRole("button", { name: "# kho-hcm" }).getAttribute("tabindex")).toBe("-1");
      });

      it("counts a name cut off by less than a pixel as cut off", () => {
        // Whole-pixel widths read as equal (783 and 783): the text is 783.34px in a 783.19px button.
        Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 783 });
        Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 783 });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 783.19, 26));
        Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 783.34, 26);
        try {
          setup(LONG, compact);
          const name = screen.getByRole("button", { name: LONG });
          expect(name.hasAttribute("tabindex")).toBe(false);
          act(() => name.focus());
          expect(popover()?.textContent).toBe(LONG);
        } finally {
          delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
        }
      });

      it("opens under the header, clear of the controls in it", () => {
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
          if (this.classList.contains("cv-head")) return new DOMRect(0, 0, 700, 91);
          if (this.classList.contains("ovt")) return new DOMRect(22, 12, 384, 26);
          return new DOMRect(22, 0, 100, 26);
        });
        setup(LONG, compact);
        fireEvent.click(screen.getByRole("button", { name: LONG }));
        // The header ends at 91px and the name starts at 12px: the popover starts 79px below the name.
        expect((popover() as HTMLElement).style.top).toBe("79px");
      });

      it("shows the full name of a truncated room on keyboard focus and hides it on Escape or blur", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        act(() => name.focus());
        expect(popover()?.textContent).toBe(LONG);
        // The popover repeats the button's own name, so assistive technology skips it.
        expect(popover()?.getAttribute("aria-hidden")).toBe("true");
        expect(screen.getAllByRole("button", { name: LONG })).toHaveLength(1);
        // One Escape closes the popover only: nothing behind it (a panel, a dialog) hears it.
        const behind = vi.fn();
        window.addEventListener("keydown", behind);
        // An Escape that cancels a word in an input method is not for the popover.
        fireEvent.keyDown(name, { key: "Escape", keyCode: 229 });
        expect(popover()).not.toBeNull();
        behind.mockClear();
        fireEvent.keyDown(name, { key: "Escape" });
        expect(popover()).toBeNull();
        expect(behind).not.toHaveBeenCalled();
        fireEvent.keyDown(name, { key: "Escape" });
        expect(behind).toHaveBeenCalledOnce();
        window.removeEventListener("keydown", behind);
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

      it("stays open for a touch tap inside it, whose blur comes after the tap", async () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        // A tap on the name opens and focuses it.
        fireEvent.click(name);
        act(() => name.focus());
        const pop = popover() as HTMLElement;
        // A touch tap inside: the pointer events come first, the focus change only after
        // the touch ends, in a later task, then the click.
        fireEvent.pointerDown(pop, { pointerType: "touch" });
        fireEvent.pointerUp(pop, { pointerType: "touch" });
        await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        act(() => name.blur());
        fireEvent.click(pop);
        expect(popover()).not.toBeNull();
        // A tap outside still closes it.
        fireEvent.pointerDown(document.body, { pointerType: "touch" });
        expect(popover()).toBeNull();
      });

      it("closes when focus moves on to another control after a press inside it", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        act(() => name.focus());
        fireEvent.pointerDown(popover() as HTMLElement);
        fireEvent.blur(name, { relatedTarget: document.body.querySelector("a, button:not(.ovt-text)") });
        expect(popover()).toBeNull();
      });

      it("keeps a hover-opened popover when the name takes focus before the hover's close", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        const hoverArea = name.parentElement as HTMLElement;
        vi.useFakeTimers();
        fireEvent.mouseEnter(hoverArea);
        fireEvent.mouseLeave(hoverArea);
        act(() => vi.advanceTimersByTime(100));
        act(() => name.focus());
        act(() => vi.advanceTimersByTime(1000));
        expect(popover()?.textContent).toBe(LONG);
      });

      it("stays open for a press inside it, so its text can be selected", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        act(() => name.focus());
        const pop = popover() as HTMLElement;
        // Pressing on the popover takes focus off the name.
        fireEvent.pointerDown(pop);
        act(() => name.blur());
        expect(popover()).not.toBeNull();
        fireEvent.mouseLeave(name.parentElement as HTMLElement);
        expect(popover()).not.toBeNull();
        fireEvent.pointerDown(document.body);
        expect(popover()).toBeNull();
      });

      it("shows the full name while hovered, and keeps it while the name has focus", () => {
        setup(LONG, compact);
        const name = screen.getByRole("button", { name: LONG });
        const hoverArea = name.parentElement as HTMLElement;
        vi.useFakeTimers();
        fireEvent.mouseEnter(hoverArea);
        expect(popover()?.textContent).toBe(LONG);
        // A short grace after leaving lets the pointer cross to the popover.
        fireEvent.mouseLeave(hoverArea);
        expect(popover()).not.toBeNull();
        fireEvent.mouseEnter(hoverArea);
        act(() => vi.advanceTimersByTime(1000));
        expect(popover()).not.toBeNull();
        fireEvent.mouseLeave(hoverArea);
        act(() => vi.advanceTimersByTime(300));
        expect(popover()).toBeNull();
        act(() => name.focus());
        fireEvent.mouseEnter(hoverArea);
        fireEvent.mouseLeave(hoverArea);
        act(() => vi.advanceTimersByTime(1000));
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

  it("keeps the narrow heading a script-only focus target, apart from the name's own tab stop", () => {
    setup(LONG, true);
    const heading = screen.getByRole("heading", { level: 1 });
    const name = screen.getByRole("button", { name: LONG });
    // Closing the mini-app sheet without its opener focuses the heading; Tab never stops on it.
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(name.hasAttribute("tabindex")).toBe(false);
    act(() => heading.focus());
    expect(document.activeElement).toBe(heading);
    expect(popover()).toBeNull();
    cleanup();
    layout(false);
    setup("# kho-hcm", true);
    expect(screen.getByRole("heading", { level: 1 }).getAttribute("tabindex")).toBe("-1");
    expect(screen.getByRole("button", { name: "# kho-hcm" }).getAttribute("tabindex")).toBe("-1");
  });

  it("lets the first click on Tasks navigate while the name's popover is open", () => {
    setup(LONG);
    fireEvent.click(screen.getByRole("button", { name: LONG }));
    expect(popover()).not.toBeNull();
    const tasks = screen.getByRole("link", { name: "Tasks 1" });
    fireEvent.pointerDown(tasks);
    expect(popover()).toBeNull();
    fireEvent.click(tasks);
    expect(screen.getByText("Tasks page")).toBeTruthy();
  });

  it("keeps the header actions in one group that may wrap its buttons", () => {
    setup(LONG);
    const tasks = screen.getByRole("link", { name: "Tasks 1" });
    const group = tasks.parentElement;
    expect(group?.classList.contains("cv-head-actions")).toBe(true);
    expect(group?.classList.contains("wrap")).toBe(true);
    expect(group?.querySelectorAll("a, button")).toHaveLength(3);
  });
});
