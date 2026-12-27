// @vitest-environment jsdom
import { App, createRouter, type Runtime, useSession } from "@dewee/app-core";
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage, type Transport } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { followAppMenu } from "./app-menu";

beforeAll(() => {
  // jsdom has no matchMedia; the shell reads it for the theme and narrow layouts.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
  window.location.hash = "";
});

/** The desktop app on its hash router, offline, so a new message waits unsent on this device. */
function startApp() {
  const base = createFixtureTransport({
    "sessions.list": () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] }),
    "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
    "chat.history": () => ({ messages: [] }),
  });
  const transport: Transport = { ...base, state: () => "offline", onState: () => () => {} };
  const runtime: Runtime = {
    platform: "desktop",
    demo: false,
    transport,
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: "u-1", name: "Lan" }, { id: "ws-1", name: "Acme" });
  window.location.hash = "#/chat/s-1";
  const router = createRouter("hash");
  render(<App runtime={runtime} router={router} />);
  return router;
}

/** The native host's menu event, as `followAppMenu` listens for it. */
function menuHost() {
  let send: ((action: unknown) => void) | undefined;
  const listen = (<T,>(_event: string, handler: (payload: T) => void) => {
    send = handler as (action: unknown) => void;
    return Promise.resolve(() => {});
  }) as Parameters<typeof followAppMenu>[0];
  return { listen, choose: (action: unknown) => act(() => send?.(action)) };
}

describe("Settings… from the app menu", () => {
  it("asks first when the conversation has an unsent message, and opens Settings only after Discard", async () => {
    const router = startApp();
    const host = menuHost();
    await followAppMenu(host.listen, (path) => void router.navigate(path));

    // The first lookup waits for the whole app to load, which is slow on a cold CI runner.
    const box = await screen.findByRole("textbox", { name: "Message" }, { timeout: 5000 });
    fireEvent.change(box, { target: { value: "chưa gửi" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("chưa gửi")).toBeTruthy();

    // Cmd+, asks before leaving; Stay keeps the conversation and its message.
    await host.choose("settings");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Unsent messages in this conversation: 1\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/chat/s-1");

    // Asked again, Discard and leave opens Settings.
    await host.choose("settings");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard and leave" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings"));
    // Longer than the first lookup alone may take, so a slow machine does not fail the test there.
  }, 20_000);
});
