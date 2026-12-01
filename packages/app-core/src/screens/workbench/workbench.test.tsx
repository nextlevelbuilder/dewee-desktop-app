// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectSwitchedOff, renderScreen } from "../../features/agents/screen-test-harness";
import WorkbenchChatScreen from "../workbench-chat";
import WorkbenchScreen from ".";

afterEach(cleanup);

describe("Workbench (dark in this build)", () => {
  it("renders the terminal as a text log whose controls are reachable but send nothing", async () => {
    const { request, view } = renderScreen(<WorkbenchScreen />, { demo: true });
    await screen.findByText("pnpm test cart · 42 passed (3.1s)");
    const log = screen.getByRole("log", { name: "Terminal session output" });
    expect(log.textContent).toContain("42 passed");
    expectSwitchedOff(screen.getByRole("textbox", { name: "Terminal input" }), request);
    for (const name of ["Detach", "bash", "New session", "Interrupt Ctrl+C", "Share result to room"]) {
      expectSwitchedOff(screen.getByRole("button", { name }), request);
    }
    expect(screen.getAllByText(/off in this build/i).length).toBeGreaterThan(0);
    expect(view.container.querySelector('[data-theme="dark"]')).not.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("shows no sample transcript outside demo builds", () => {
    const { request } = renderScreen(<WorkbenchScreen />, { demo: false });
    expect(screen.getByRole("log").textContent).not.toContain("passed");
    expect(screen.getByText("Not connected")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expectSwitchedOff(screen.getByRole("textbox", { name: "Terminal input" }), request);
    for (const name of ["Detach", "New session", "Interrupt Ctrl+C", "Share result to room"]) {
      expectSwitchedOff(screen.getByRole("button", { name }), request);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps command approval and the composer switched off in the chat view", async () => {
    const { request } = renderScreen(<WorkbenchChatScreen />, { demo: true });
    await screen.findByRole("button", { name: "Run once" });
    for (const name of ["Run once", "Allow for this session", "Deny"]) {
      expectSwitchedOff(screen.getByRole("button", { name }), request);
    }
    expectSwitchedOff(screen.getByRole("textbox", { name: "Message to the coding agent" }), request);
    expect(request).not.toHaveBeenCalled();
  });
});
