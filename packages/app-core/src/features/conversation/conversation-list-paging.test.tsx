// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type FixtureHandler, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { ChatRoom } from "./room";
import { discardUnsettled } from "./unsettled";

const agentsList: FixtureHandler = () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] });

/**
 * A conversation list served the way the web transport answers `sessions.list`: `size` rows
 * a page, `{cursor}` for the next one, `nextCursor` while more remain. Each workspace has its
 * own list; `fail` makes the reads it names fail.
 */
function pagedSessions(lists: Record<string, string[]>, size = 2) {
  const cursors: Array<string | undefined> = [];
  const fail = new Set<string>();
  const handler: FixtureHandler = (params) => {
    const cursor = (params as { cursor?: string } | undefined)?.cursor;
    cursors.push(cursor);
    if (fail.has(cursor ?? "")) throw new Error("socket closed");
    const keys = lists[useSession.getState().workspace?.id ?? ""] ?? [];
    const start = Number(cursor ?? 0);
    const end = Math.min(start + size, keys.length);
    return {
      sessions: keys.slice(start, end).map((key) => ({ key, agentId: "quote", label: `Conversation ${key}` })),
      ...(end < keys.length ? { nextCursor: String(end) } : {}),
    };
  };
  return { handler, cursors, fail };
}

function setup(path: string, sessions: FixtureHandler) {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport({
      "sessions.list": sessions,
      "agents.list": agentsList,
      "chat.history": () => ({ messages: [] }),
    }),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-a", name: "A" });
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom /> }], { initialEntries: [path] });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const listed = () =>
  within(screen.getAllByRole("navigation", { name: "Conversations" })[0]!)
    .queryAllByRole("link")
    .map((a) => a.textContent)
    .filter((t) => t?.startsWith("Conversation "));

describe("conversation list paging", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("shows more conversations on request until the list ends", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3", "s-4"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1"]);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1", "Conversation s-2", "Conversation s-3"]);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toHaveLength(5);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(list.cursors).toEqual([undefined, "2", "4"]);
  });

  it("shows a conversation once when the list moved between pages", async () => {
    let shifted = false;
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"] });
    const handler: FixtureHandler = (params, emit, options) => {
      // A new conversation was started before the next page was read: s-1 is listed again.
      if (shifted)
        return {
          sessions: [
            { key: "s-1", agentId: "quote", label: "Conversation s-1" },
            { key: "s-2", agentId: "quote", label: "Conversation s-2" },
          ],
        };
      shifted = true;
      return list.handler(params, emit, options);
    };
    setup("/chat/s-0", handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1", "Conversation s-2"]);
  });

  it("keeps the list shown when a further page fails, and retries only that page", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2"] });
    list.fail.add("2");
    setup("/chat/s-0", list.handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(3_000);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1"]);
    expect(screen.getByText(/^Couldn't load more conversations\./)).toBeTruthy();
    // The list itself did not fail, and the open conversation stays open.
    expect(screen.queryByText(/^Couldn't load conversations\./)).toBeNull();
    expect(screen.getByRole("heading", { name: "Conversation s-0" })).toBeTruthy();
    list.fail.clear();
    const before = list.cursors.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(list.cursors.slice(before)).toEqual(["2"]);
    expect(listed()).toHaveLength(3);
  });

  it("opens a conversation linked from a later page, reading on until it is listed", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3", "s-4"] });
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      if ((params as { cursor?: string } | undefined)?.cursor !== "4") return list.handler(params, emit, options);
      // The page holding it is slow to answer.
      return new Promise((resolve) => {
        release = () => resolve(list.handler(params, emit, options));
      });
    };
    setup("/chat/s-4", handler);
    await flush(200);
    expect(release).not.toBeNull();
    // Not reported missing while the rest of the list is still being read.
    expect(screen.queryByText("This room isn't available")).toBeNull();
    act(() => release?.());
    await flush(50);
    expect(await screen.findByRole("heading", { name: "Conversation s-4" })).toBeTruthy();
    expect(list.cursors).toEqual([undefined, "2", "4"]);
    expect(screen.queryByText("This room isn't available")).toBeNull();
  });

  it("says a conversation is unavailable only once the whole list was read", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2"] });
    setup("/chat/gone", list.handler);
    await flush(200);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
    expect(list.cursors).toEqual([undefined, "2"]);
  });

  it("starts the list of another workspace from its first page", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"], "ws-b": ["b-0", "b-1", "b-2"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toHaveLength(4);
    const before = list.cursors.length;
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-b", name: "B" }));
    await flush(200);
    // The open conversation is not in this workspace: its list is read from the first page
    // (never from where the last workspace's list stopped) to its end, then it is reported missing.
    expect(list.cursors.slice(before)).toEqual([undefined, "2"]);
    expect(listed()).toEqual(["Conversation b-0", "Conversation b-1", "Conversation b-2"]);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
  });

  it("offers more in another workspace from that workspace's own first page", async () => {
    // The open conversation's key is on the first page of both lists, so nothing is read on its own.
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"], "ws-b": ["s-0", "b-1", "b-2"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toHaveLength(4);
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-b", name: "B" }));
    await flush(200);
    expect(listed()).toEqual(["Conversation s-0", "Conversation b-1"]);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation b-1", "Conversation b-2"]);
    expect(list.cursors).toEqual([undefined, "2", undefined, "2"]);
  });
});
