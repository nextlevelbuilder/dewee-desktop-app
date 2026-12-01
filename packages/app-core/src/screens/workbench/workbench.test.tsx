// @vitest-environment jsdom
import { createCapabilities, createPreferences, DEMO_CAPABILITIES, memoryStorage, type Transport } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import WorkbenchChatScreen from "../workbench-chat";
import WorkbenchScreen from ".";

function setup(Screen: ComponentType, demo: boolean) {
  const request = vi.fn(async () => {
    throw new Error("Workbench must not call the server in this build");
  });
  const transport: Transport = {
    kind: "fixture",
    request,
    subscribe: () => () => {},
    onState: () => () => {},
    state: () => "connected",
    dispose: () => {},
  };
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport,
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <Screen />
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { request, view };
}

afterEach(cleanup);

describe("Workbench (dark in this build)", () => {
  it("renders the terminal as a text log with a disabled input and never calls the server", async () => {
    const { request, view } = setup(WorkbenchScreen, true);
    await screen.findByText("pnpm test cart · 42 passed (3.1s)");
    const log = screen.getByRole("log", { name: "Terminal session output" });
    expect(log.textContent).toContain("42 passed");
    expect(screen.getByRole("textbox", { name: "Terminal input" })).toHaveProperty("disabled", true);
    for (const name of ["Detach", "New session", "Share result to room"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    expect(screen.getAllByText(/off in this build/i).length).toBeGreaterThan(0);
    expect(view.container.querySelector('[data-theme="dark"]')).not.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("shows no sample transcript outside demo builds", () => {
    setup(WorkbenchScreen, false);
    expect(screen.getByRole("log").textContent).not.toContain("passed");
    expect(screen.getByText("Not connected")).toBeTruthy();
  });

  it("keeps command approval and the composer disabled in the chat view", async () => {
    const { request } = setup(WorkbenchChatScreen, true);
    await screen.findByRole("button", { name: "Run once" });
    for (const name of ["Run once", "Allow for this session", "Deny"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    expect(screen.getByRole("textbox", { name: "Message to the coding agent" })).toHaveProperty("disabled", true);
    expect(request).not.toHaveBeenCalled();
  });
});
