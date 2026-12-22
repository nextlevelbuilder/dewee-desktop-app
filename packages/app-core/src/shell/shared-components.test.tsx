// @vitest-environment jsdom
import { createCapabilities, createPreferences, createSignedOutTransport, memoryStorage } from "@dewee/core";
import { Dialog, ReasonButton, Tabs } from "@dewee/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import { SettingsLayout } from "./settings-nav";

afterEach(cleanup);

function RunTabs() {
  const [value, setValue] = useState<"all" | "mine" | "done">("all");
  return (
    <Tabs
      label="Runs"
      idPrefix="runs"
      value={value}
      onChange={setValue}
      tabs={[
        { id: "all", label: "All" },
        { id: "mine", label: "Mine" },
        { id: "done", label: "Done" },
      ]}
    />
  );
}

describe("Tabs keyboard", () => {
  it("moves selection and focus with arrows, wrapping, and Home/End", () => {
    render(<RunTabs />);
    const tab = (name: string) => screen.getByRole("tab", { name });
    tab("All").focus();
    fireEvent.keyDown(tab("All"), { key: "ArrowRight" });
    expect(tab("Mine").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Mine"));
    fireEvent.keyDown(tab("Mine"), { key: "End" });
    expect(document.activeElement).toBe(tab("Done"));
    fireEvent.keyDown(tab("Done"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("All"));
    fireEvent.keyDown(tab("All"), { key: "ArrowLeft" });
    expect(tab("Done").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tab("Done"), { key: "Home" });
    expect(tab("All").getAttribute("tabindex")).toBe("0");
    expect(tab("Done").getAttribute("tabindex")).toBe("-1");
  });
});

describe("Tabs key handling", () => {
  it("cancels only the keys it handles, so they never scroll the page", () => {
    render(<RunTabs />);
    const all = screen.getByRole("tab", { name: "All" });
    all.focus();
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.keyDown(all, { key: "End" })).toBe(false);
    const done = screen.getByRole("tab", { name: "Done" });
    expect(fireEvent.keyDown(done, { key: "ArrowLeft" })).toBe(false);
    expect(fireEvent.keyDown(done, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(done, { key: "ArrowLeft", altKey: true })).toBe(true);
  });

  it("follows a right-to-left direction set by CSS, not only by the dir attribute", () => {
    render(
      <div style={{ direction: "rtl" }}>
        <RunTabs />
      </div>,
    );
    const all = screen.getByRole("tab", { name: "All" });
    all.focus();
    fireEvent.keyDown(all, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Mine" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("ReasonButton", () => {
  it("stays focusable but never submits", () => {
    const submit = vi.fn((e: SubmitEvent) => e.preventDefault());
    render(
      <form onSubmit={(e) => submit(e.nativeEvent as SubmitEvent)}>
        <ReasonButton reason="Only owners can invite">Invite</ReasonButton>
      </form>,
    );
    const button = screen.getByRole("button", { name: "Invite" });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(submit).not.toHaveBeenCalled();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Only owners can invite").id).toBe(button.getAttribute("aria-describedby"));
  });
});

describe("SettingsLayout", () => {
  it("lists the settings sections in design order and marks the current one", () => {
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      transport: createSignedOutTransport("web"),
      capabilities: createCapabilities({}),
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    const router = createMemoryRouter([{ path: "*", element: <SettingsLayout>members body</SettingsLayout> }], {
      initialEntries: ["/members"],
    });
    render(
      <RuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </RuntimeProvider>,
    );
    const nav = screen.getByRole("navigation", { name: "Workspace settings" });
    const links = Array.from(nav.querySelectorAll("a"));
    expect(links.map((a) => a.textContent)).toEqual([
      "Account & appearance",
      "Members & roles",
      "Agent approvals",
      "Usage & budget",
      "Audit log",
      "Partners",
      "Connectors & MCP",
    ]);
    expect(links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual(["Members & roles"]);
    expect(screen.getByText("members body")).toBeTruthy();
  });
});

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open details
      </button>
      <a href="#behind">Behind link</a>
      <Dialog open={open} onClose={() => setOpen(false)} title="Details">
        <button type="button">First</button>
        <input aria-label="Middle" />
        <button type="button" onClick={() => setOpen(false)}>
          Last
        </button>
      </Dialog>
    </>
  );
}

describe("Dialog focus management", () => {
  const openDialog = () => {
    render(<DialogHarness />);
    const opener = screen.getByRole("button", { name: "Open details" });
    opener.focus();
    fireEvent.click(opener);
    return opener;
  };

  it("moves focus in and wraps Tab from the last control to the first", () => {
    openDialog();
    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });
    expect(document.activeElement).toBe(first);
    last.focus();
    const tab = fireEvent.keyDown(last, { key: "Tab" });
    expect(tab).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab from the first control to the last", () => {
    openDialog();
    const first = screen.getByRole("button", { name: "First" });
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Last" }));
  });

  it("lets Tab move normally between inner controls", () => {
    openDialog();
    const first = screen.getByRole("button", { name: "First" });
    expect(fireEvent.keyDown(first, { key: "Tab" })).toBe(true);
  });

  it("makes the page behind inert and hidden, then restores it", () => {
    const opener = openDialog();
    const behind = screen.getByText("Behind link");
    expect(opener.hasAttribute("inert")).toBe(true);
    expect(behind.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("link", { name: "Behind link" })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener.hasAttribute("inert")).toBe(false);
    expect(behind.hasAttribute("aria-hidden")).toBe(false);
  });

  it("pulls stray focus back inside", () => {
    openDialog();
    screen.getByText("Behind link").focus();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });

  it("stays open for the Escape that cancels a word in an input method", () => {
    openDialog();
    const box = screen.getByRole("textbox", { name: "Middle" });
    fireEvent.keyDown(box, { key: "Escape", isComposing: true });
    // WebKit marks that key only with code 229.
    fireEvent.keyDown(box, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("returns focus to the opener after Escape or an inner close button", () => {
    const opener = openDialog();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Middle" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("button", { name: "Last" }));
    expect(document.activeElement).toBe(opener);
  });

  it("keeps an attribute the page set itself", () => {
    render(
      <>
        <div aria-hidden="false" data-testid="pre">
          pre
        </div>
        <Dialog open onClose={() => {}} title="T">
          <button type="button">Only</button>
        </Dialog>
      </>,
    );
    const pre = screen.getByTestId("pre");
    expect(pre.getAttribute("aria-hidden")).toBe("true");
    cleanup();
    expect(pre.getAttribute("aria-hidden")).toBe("false");
  });
});
