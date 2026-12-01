// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../../runtime";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { ChatRoom } from "./room";
import { discardUnsettled, unsettledCount } from "./unsettled";

const OTHER_WORKSPACE: SignedInAccount = { ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other Workspace" } };

const handlers: Record<string, FixtureHandler> = {
  "sessions.list": () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] }),
  "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
  "chat.history": () => ({ messages: [] }),
};

const QUEUED = "Waiting on this device · sends when you're back online";

/** The live room inside the shell's real session scope and observer, offline so a message waits. */
function setup() {
  const send = vi.fn(() => ({ runId: "r1" }));
  const base = createFixtureTransport({ ...handlers, "chat.send": send });
  const transport: Transport = { ...base, state: () => "offline", onState: () => () => {} };
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport,
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  renderScreen(
    runtime,
    <SessionScoped>
      <ChatRoom roomId="s-1" />
    </SessionScoped>,
    "/chat/s-1",
    { adapter: fake.adapter },
  );
  const switchTo = (account: SignedInAccount) => act(() => fake.setSession({ status: "signed-in", account }));
  const end = () => act(() => fake.setSession({ status: "signed-out" }));
  return { switchTo, end, send };
}

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  discardUnsettled();
  useSession.getState().setSession(null, null);
});

describe("unsettled messages across the shell's session-scoped remount", () => {
  it("are kept for the same identity and never shown or sent under another", async () => {
    const { switchTo, send } = setup();
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "giữ cho workspace này" } });
    fireEvent.keyDown(box, { key: "Enter" });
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

  it("are discarded when the session ends (sign-out, expiry or revocation)", async () => {
    const { end } = setup();
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "trước khi hết phiên" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(unsettledCount()).toBe(1));
    end();
    await waitFor(() => expect(useSession.getState().user).toBeNull());
    expect(unsettledCount()).toBe(0);
  });
});
