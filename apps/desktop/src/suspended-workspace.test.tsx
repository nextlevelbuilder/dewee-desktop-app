// @vitest-environment jsdom
import { App, connectWorkspaces, createRouter, type Runtime, SignInAdapterProvider, useSession } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDesktopSession } from "./desktop-session";
import { createHost, hold, LAN, signal, ws } from "./workspace-host.test-utils";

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

/** The shell's switch time limit (`LOAD_TIMEOUT_MS` in the app-core shell). */
const SHELL_SWITCH_TIMEOUT_MS = 15_000;

it.each([
  ["opens it", "ws_2", [ws("ws_1", "active"), ws("ws_2", "active")]],
  ["refuses it", "ws_1", [ws("ws_1", "active"), ws("ws_2", "suspended")]],
] as const)(
  "holds changes after a switch the shell gave up on until the host %s, and says where the person is",
  async (_name, end, late) => {
    const { host, list } = await startApp();
    await list([ws("ws_1", "active"), ws("ws_2", "active")]);
    fireEvent.change(await box(), { target: { value: "bản nháp chưa gửi" } });
    const release = hold(host, "auth_open_workspace");
    fireEvent.click(await screen.findByRole("button", { name: /Switch workspace/ }));
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("menuitemradio", { name: /ws_2/ }));
      await act(() => vi.advanceTimersByTimeAsync(SHELL_SWITCH_TIMEOUT_MS));
      // The host's session still names the old one, but that is not its answer.
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(useSession.getState()).toMatchObject({ workspace: { id: "ws_1" }, workspaceUnconfirmed: true, lateSwitch: null });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getAllByText(/Switching to Name ws_2 is taking longer than expected/)).not.toHaveLength(0);

    host.workspaces = [...late];
    release();
    await waitFor(() => expect(useSession.getState().workspaceUnconfirmed).toBe(false));
    expect(openIn()).toBe(end);
    if (end === "ws_2") expect(await screen.findAllByText("The switch to Name ws_2 finished after all.")).not.toHaveLength(0);
    else {
      expect(await screen.findAllByText("Couldn't switch to Name ws_2. You're still in One.")).not.toHaveLength(0);
      expect(screen.queryByText(/finished after all|taking longer/)).toBeNull();
    }
    expect((await box()).value).toBe(end === "ws_1" ? "bản nháp chưa gửi" : "");
  },
  30_000,
);

it.each([
  ["at once", 0],
  ["after a while", 5_000],
  ["later than the shell waits for a switch", 20_000],
])(
  "says that a second choice was refused after a first one that took too long, with the list read %s",
  async (_name, delay) => {
    const { host, list } = await startApp();
    await list([ws("ws_1", "active"), ws("ws_2", "active"), ws("ws_3", "active")]);
    const releaseOpen = hold(host, "auth_open_workspace");
    const choose = async (name: RegExp) => {
      fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitemradio", { name }));
      });
    };
    await screen.findByRole("button", { name: /Switch workspace/ });
    vi.useFakeTimers();
    try {
      await choose(/ws_2/);
      await act(() => vi.advanceTimersByTimeAsync(SHELL_SWITCH_TIMEOUT_MS));
      expect(useSession.getState().workspaceUnconfirmed).toBe(true);
      await choose(/ws_3/);
      host.workspaces = [ws("ws_1", "active"), ws("ws_2", "suspended"), ws("ws_3", "suspended")];
      const releaseList = delay ? hold(host, "client_workspaces") : () => {};
      releaseOpen();
      await act(() => vi.advanceTimersByTimeAsync(delay));
      releaseList();
      await act(() => vi.advanceTimersByTimeAsync(0));
    } finally {
      vi.useRealTimers();
    }
    expect(host.calls.filter((c) => c.command === "auth_open_workspace").map((c) => c.args?.workspaceId)).toEqual(["ws_2", "ws_3"]);
    expect(await screen.findAllByText("Couldn't switch to Name ws_3. You're still in One.")).not.toHaveLength(0);
    expect(useSession.getState()).toMatchObject({ workspace: { id: "ws_1" }, switchingTo: null, workspaceUnconfirmed: false });
    // What was refused is no longer offered.
    await waitFor(() => expect(useSession.getState().workspaces.map((w) => w.id)).toEqual(["ws_1"]));
  },
  30_000,
);

it("says that the last choice was refused when the shell gave up on both", async () => {
  const { host, list } = await startApp();
  await list([ws("ws_1", "active"), ws("ws_2", "active"), ws("ws_3", "active")]);
  const release = hold(host, "auth_open_workspace");
  await screen.findByRole("button", { name: /Switch workspace/ });
  vi.useFakeTimers();
  try {
    for (const name of [/ws_2/, /ws_3/]) {
      fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name }));
      await act(() => vi.advanceTimersByTimeAsync(SHELL_SWITCH_TIMEOUT_MS));
    }
    expect(useSession.getState()).toMatchObject({ switchingTo: null, workspaceUnconfirmed: true });
    host.workspaces = [ws("ws_1", "active")];
    release();
    await act(() => vi.advanceTimersByTimeAsync(0));
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findAllByText("Couldn't switch to Name ws_3. You're still in One.")).not.toHaveLength(0);
  expect(screen.queryByText(/Couldn't switch to Name ws_2/)).toBeNull();
  expect(useSession.getState()).toMatchObject({ workspace: { id: "ws_1" }, workspaceUnconfirmed: false });
  // Told once: closing it is the end of it.
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await list([ws("ws_1", "active"), ws("ws_2", "active")]);
  expect(screen.queryByText(/Couldn't switch/)).toBeNull();
}, 30_000);
