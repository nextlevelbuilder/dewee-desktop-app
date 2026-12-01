// @vitest-environment jsdom
import {
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../../runtime";
import SettingsScreen from "../../screens/settings";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { ChatRoom } from "./room";
import { discardUnsettled, unsettledCount } from "./unsettled";
import { announceSignOut, signOutsSettled } from "./verified-key";

const OTHER_WORKSPACE: SignedInAccount = { ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other Workspace" } };
const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };

const QUEUED = "Waiting on this device · sends when you're back online";

/**
 * The live room inside the shell's real session scope and observer. Offline by default,
 * so a message waits; `history` is what `chat.history` returns now.
 */
function setup(opts: { connection?: ConnectionState; send?: FixtureHandler; shellWorkspace?: SignedInAccount["workspace"] } = {}) {
  const send = vi.fn(opts.send ?? (() => ({ runId: "r1" })));
  let history: unknown[] = [];
  const base = createFixtureTransport({
    "sessions.list": () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] }),
    "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
    "chat.history": () => ({ messages: history }),
    "chat.send": send,
  });
  const connection = opts.connection ?? "offline";
  const transport: Transport = { ...base, state: () => connection, onState: () => () => {} };
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport,
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, opts.shellWorkspace ?? TEST_ACCOUNT.workspace);
  const { router } = renderScreen(
    runtime,
    <SessionScoped>
      <ChatRoom roomId="s-1" />
    </SessionScoped>,
    "/chat/s-1",
    { adapter: fake.adapter, routes: [{ path: "/settings", element: <SettingsScreen /> }] },
  );
  const switchTo = (account: SignedInAccount) => act(() => fake.setSession({ status: "signed-in", account }));
  /** The session expires or is revoked: the adapter reports signed out, no sign-out flow runs. */
  const expire = () => act(() => fake.setSession({ status: "signed-out" }));
  const open = (path: string) => act(() => router.navigate(path));
  const setHistory = (messages: unknown[]) => {
    history = messages;
  };
  return { router, switchTo, expire, open, send, setHistory };
}

async function type(text: string) {
  const box = await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

const closing: (() => void)[] = [];

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  for (const close of closing.splice(0)) close();
  discardUnsettled();
  useSession.getState().setSession(null, null);
});

describe("unsettled messages across the shell's session-scoped remount", () => {
  it("are kept for the same identity and never shown or sent under another", async () => {
    const { switchTo, send } = setup();
    await type("giữ cho workspace này");
    expect(await screen.findByText(QUEUED)).toBeTruthy();

    // Another workspace: the route remounts under the new identity and shows none of them.
    switchTo(OTHER_WORKSPACE);
    await waitFor(() => expect(useSession.getState().workspace?.id).toBe("ws-other"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Supplier quotes" })).toBeTruthy());
    expect(screen.queryByText("giữ cho workspace này")).toBeNull();
    expect(unsettledCount()).toBe(1);

    // Back to the same identity: the remounted room restores them, still waiting.
    switchTo(TEST_ACCOUNT);
    expect(await screen.findByText("giữ cho workspace này")).toBeTruthy();
    expect(screen.getByText(QUEUED)).toBeTruthy();
    expect(unsettledCount()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("stay hidden through an expired session and come back, checked against history, for the same identity only", async () => {
    const { router, switchTo, expire, open, send, setHistory } = setup({
      connection: "connected",
      send: () => {
        throw new Error("socket closed");
      },
    });
    await type("báo giá tháng này");
    expect(await screen.findByText("Not confirmed yet · we'll check before sending again")).toBeTruthy();

    expire();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(unsettledCount()).toBe(1);

    // Another account on this device never sees it.
    switchTo(OTHER_ACCOUNT);
    await open("/chat/s-1");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Supplier quotes" })).toBeTruthy());
    expect(screen.queryByText("báo giá tháng này")).toBeNull();

    // The same identity signs in again; meanwhile history shows a copy that may be it.
    expire();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    setHistory([{ role: "user", content: "báo giá tháng này" }]);
    switchTo(TEST_ACCOUNT);
    await open("/chat/s-1");
    expect(await screen.findByText("Couldn't confirm")).toBeTruthy();
    // Restored and reconciled, never resent on its own.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("are discarded when their account signs out on purpose", async () => {
    const { router, open } = setup();
    await type("trước khi đăng xuất");
    await waitFor(() => expect(unsettledCount()).toBe(1));
    await open("/settings");
    fireEvent.click(await screen.findByText("Sign out of this account"));
    expect(within(screen.getByRole("dialog")).getByText(/This device has 1 unsent message\./)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(unsettledCount()).toBe(0);
  });

  it("never hold up the sign-in redirect when the session expires with messages that can't be kept", async () => {
    // The shell shows another workspace than the adapter's account, so there is no verified key.
    const { router, expire } = setup({ shellWorkspace: { id: "ws-unverified", name: "Unverified" } });
    await type("không giữ được");
    await waitFor(() => expect(unsettledCount()).toBe(1));
    expire();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("are discarded once this window confirms the sign-out another window announced", async () => {
    // Capture the message another window sends for this account; nothing is kept yet.
    const heard: unknown[] = [];
    const otherWindow = new BroadcastChannel("dewee:sign-out");
    otherWindow.onmessage = (e) => heard.push(e.data);
    closing.push(() => otherWindow.close());
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));

    const { router, switchTo, expire, open } = setup();
    await type("bị bỏ khi đăng xuất ở cửa sổ khác");
    expect(await screen.findByText(QUEUED)).toBeTruthy();
    // While the account is still signed in here, the message alone discards nothing.
    otherWindow.postMessage(heard[0]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await act(() => signOutsSettled());
    expect(screen.getByText("bị bỏ khi đăng xuất ở cửa sổ khác")).toBeTruthy();
    expect(unsettledCount()).toBe(1);

    // This window then sees the session end, which confirms it.
    expire();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    await waitFor(() => expect(unsettledCount()).toBe(0));
    switchTo(TEST_ACCOUNT);
    await open("/chat/s-1");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Supplier quotes" })).toBeTruthy());
    expect(screen.queryByText("bị bỏ khi đăng xuất ở cửa sổ khác")).toBeNull();
  });
});
