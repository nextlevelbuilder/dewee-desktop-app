// @vitest-environment jsdom
import { App, connectWorkspaces, createRouter, type Runtime, SignInAdapterProvider, useSession } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import { createDesktopSession } from "./desktop-session";
import { createHost, LAN, signal, ws } from "./workspace-host.test-utils";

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

let disconnect = () => {};
afterEach(() => {
  disconnect();
  cleanup();
  useSession.getState().setSession(null, null);
  window.location.hash = "";
});

/** The desktop app over the real native-session adapter, in a conversation. */
async function startApp() {
  const host = createHost([ws("ws_1", "active"), ws("ws_2", "active")], { ...LAN, workspace: { id: "ws_1", name: "One" } });
  const session = await createDesktopSession(host.bridge);
  disconnect = connectWorkspaces(session.workspaces);
  const runtime: Runtime = {
    platform: "desktop",
    demo: false,
    transport: session.transport,
    capabilities: session.capabilities,
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  window.location.hash = "#/chat/s-1";
  render(
    <SignInAdapterProvider adapter={session.adapter}>
      <App runtime={runtime} router={createRouter("hash")} />
    </SignInAdapterProvider>,
  );
  const list = async (workspaces: unknown[]) => {
    host.workspaces = workspaces;
    await act(async () => session.adapter.workspaceList?.recheck(signal()));
  };
  return { host, list };
}

const box = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" }, { timeout: 10_000 });
const openIn = () => useSession.getState().workspace?.id;

it("keeps a draft through a suspension, whether the person waits or works elsewhere meanwhile", async () => {
  const { host, list } = await startApp();
  fireEvent.change(await box(), { target: { value: "bản nháp chưa gửi" } });

  // Suspended while in use: the notice takes the composer's place and nobody is moved.
  await list([ws("ws_1", "suspended"), ws("ws_2", "active")]);
  expect(await screen.findByRole("region", { name: "This workspace is inactive" })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  expect(openIn()).toBe("ws_1");

  // Active again: the person is simply back in it.
  await list([ws("ws_1", "active"), ws("ws_2", "active")]);
  expect((await box()).value).toBe("bản nháp chưa gửi");
  expect(host.calls.some((c) => c.command === "auth_open_workspace")).toBe(false);

  // Suspended once more, and the person goes on in the other one.
  await list([ws("ws_1", "suspended"), ws("ws_2", "active")]);
  fireEvent.click(await screen.findByRole("button", { name: "Open \u2068Name ws_2\u2069" }));
  await waitFor(() => expect(openIn()).toBe("ws_2"));
  expect((await box()).value).toBe("");

  // Active again: it is offered next to the one in use, and the draft is there.
  await list([ws("ws_1", "active"), ws("ws_2", "active")]);
  expect(openIn()).toBe("ws_2");
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  await waitFor(() => expect(openIn()).toBe("ws_1"));
  expect((await box()).value).toBe("bản nháp chưa gửi");
}, 30_000);
