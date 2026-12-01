// @vitest-environment jsdom
import { createCapabilities, createPreferences, createSignedOutTransport, memoryStorage } from "@dewee/core";
import { ReasonButton, Tabs } from "@dewee/ui";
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
