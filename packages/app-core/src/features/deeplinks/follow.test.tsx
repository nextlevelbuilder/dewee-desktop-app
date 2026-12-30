// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useSession } from "../../shell/session";
import { createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { DEEP_LINK_TTL_MS, type DeepLink, DeepLinkFollower } from "./follow";

const WORKSPACE = TEST_ACCOUNT.workspace!;
const OTHER = { id: "ws-other", name: "Other Workspace" };
const LINK: DeepLink = { workspaceId: WORKSPACE.id, kind: "rooms", roomId: "room-1", messageId: "m-9" };

function setup(link: DeepLink | null, signedIn = true) {
  let waiting = link;
  const listeners = new Set<() => void>();
  const host = {
    take: vi.fn(async () => {
      const now = waiting;
      waiting = null;
      return now;
    }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      listener();
      return () => listeners.delete(listener);
    },
  };
  if (signedIn) useSession.getState().setSession(TEST_ACCOUNT.user, WORKSPACE);
  const { runtime } = createTestRuntime({ demo: false });
  const { router } = renderScreen({ ...runtime, deepLinks: host }, <DeepLinkFollower />, "/chat", {
    routes: [{ path: "*", element: <DeepLinkFollower /> }],
  });
  return { router, host };
}

const where = (router: ReturnType<typeof setup>["router"]) => `${router.state.location.pathname}${router.state.location.search}`;

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
  useSession.setState({ switcher: null, workspacesListed: false });
});

describe("following a link", () => {
  it("shows the conversation it names, and nothing more", async () => {
    const { router } = setup(LINK);
    await waitFor(() => expect(where(router)).toBe("/rooms/room-1?message=m-9"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("waits for a sign-in before taking it", async () => {
    const { router, host } = setup(LINK, false);
    expect(host.take).not.toHaveBeenCalled();
    act(() => useSession.getState().setSession(TEST_ACCOUNT.user, WORKSPACE));
    await waitFor(() => expect(where(router)).toBe("/rooms/room-1?message=m-9"));
  });

  it("asks before switching workspace", async () => {
    const switcher = vi.fn(async () => OTHER);
    useSession.getState().setSession(TEST_ACCOUNT.user, WORKSPACE);
    useSession.getState().setWorkspaces([WORKSPACE, OTHER], switcher);
    const { router } = setup({ ...LINK, workspaceId: OTHER.id, messageId: null });
    fireEvent.click(await screen.findByRole("button", { name: "Switch workspace" }));
    await waitFor(() => expect(where(router)).toBe("/rooms/room-1"));
    expect(switcher).toHaveBeenCalledWith(OTHER.id);
  });

  it("says nothing about another workspace until the workspaces are read", async () => {
    const { host } = setup({ ...LINK, workspaceId: OTHER.id });
    await waitFor(() => expect(host.take).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => useSession.getState().setWorkspaces([WORKSPACE, OTHER], async () => OTHER));
    await screen.findByRole("button", { name: "Switch workspace" });
  });

  it("withdraws the question once the link is too old", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useSession.getState().setSession(TEST_ACCOUNT.user, WORKSPACE);
    useSession.getState().setWorkspaces([WORKSPACE, OTHER], async () => OTHER);
    setup({ ...LINK, workspaceId: OTHER.id });
    await screen.findByRole("button", { name: "Switch workspace" });
    await act(() => vi.advanceTimersByTimeAsync(DEEP_LINK_TTL_MS));
    expect(screen.queryByRole("dialog")).toBeNull();
    vi.useRealTimers();
  });

  it("says a link into a workspace the person lacks is unavailable", async () => {
    useSession.getState().setSession(TEST_ACCOUNT.user, WORKSPACE);
    useSession.getState().setWorkspaces([WORKSPACE], async () => WORKSPACE);
    const { router } = setup({ ...LINK, workspaceId: "ws-unknown" });
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(where(router)).toBe("/chat");
  });
});
