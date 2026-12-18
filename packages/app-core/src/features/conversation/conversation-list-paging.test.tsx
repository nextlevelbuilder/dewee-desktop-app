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

function setup(path: string, sessions: FixtureHandler, compact = false) {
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
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom forceCompact={compact} /> }], {
    initialEntries: [path],
  });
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
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      if ((params as { cursor?: string } | undefined)?.cursor !== "2") return list.handler(params, emit, options);
      const answer = list.handler(params, emit, options);
      return new Promise((resolve) => {
        release = () => resolve(answer);
      });
    };
    setup("/chat/s-0", handler);
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1"]);
    // A second press while the page is read reads nothing more.
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(10);
    fireEvent.click(screen.getByRole("button", { name: "Loading more…" }));
    await flush(10);
    act(() => release?.());
    await flush(50);
    expect(listed()).toEqual(["Conversation s-0", "Conversation s-1", "Conversation s-2", "Conversation s-3"]);
    expect(list.cursors).toEqual([undefined, "2"]);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(listed()).toHaveLength(5);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(list.cursors).toEqual([undefined, "2", "4"]);
  });

  it("reads the whole list again when it moved between pages, showing each conversation once", async () => {
    const lists = { "ws-a": ["s-0", "s-1", "s-2", "s-3"] };
    const list = pagedSessions(lists);
    setup("/chat/s-0", list.handler);
    await flush(50);
    // A conversation is started before the next page is read: every row moves down one, so
    // the next page repeats s-1, and the new one is not listed yet.
    lists["ws-a"].unshift("s-new");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(list.cursors).toEqual([undefined, "2", undefined, "2"]);
    expect(listed()).toEqual(["Conversation s-new", "Conversation s-0", "Conversation s-1", "Conversation s-2"]);
  });

  it("does not read the new workspace's list again for a page of the last one that moved", async () => {
    const lists = { "ws-a": ["s-0", "s-1", "s-2", "s-3"], "ws-b": ["s-0", "b-1"] };
    const list = pagedSessions(lists);
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      if ((params as { cursor?: string } | undefined)?.cursor !== "2") return list.handler(params, emit, options);
      const answer = list.handler(params, emit, options);
      return new Promise((resolve) => {
        release = () => resolve(answer);
      });
    };
    setup("/chat/s-0", handler);
    await flush(50);
    lists["ws-a"].unshift("s-new");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(20);
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-b", name: "B" }));
    await flush(100);
    const reads = list.cursors.length;
    act(() => release?.());
    await flush(100);
    expect(list.cursors.length).toBe(reads);
  });

  it("shows each conversation once when the list moves again while it is read again", async () => {
    const lists = { "ws-a": ["s-0", "s-1", "s-2", "s-3"] };
    const list = pagedSessions(lists);
    const handler: FixtureHandler = (params, emit, options) => {
      // The fourth read (the second page, read again) finds yet another new conversation.
      if (list.cursors.length === 3) lists["ws-a"].unshift("s-newer");
      return list.handler(params, emit, options);
    };
    setup("/chat/s-0", handler);
    await flush(50);
    lists["ws-a"].unshift("s-new");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(list.cursors).toEqual([undefined, "2", undefined, "2"]);
    const shown = listed();
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown).toContain("Conversation s-0");
  });

  it("counts reading the moved list again as loading, so neither Show more nor a search cuts it short", async () => {
    const lists = { "ws-a": ["s-0", "s-1", "s-2", "s-3", "s-4", "s-5"] };
    const list = pagedSessions(lists);
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      // The list's first page, read again once the second showed it moved, is slow to answer.
      if (list.cursors.length !== 2) return list.handler(params, emit, options);
      const answer = list.handler(params, emit, options);
      return new Promise((resolve) => {
        release = () => resolve(answer);
      });
    };
    setup("/chat/s-0", handler);
    await flush(50);
    lists["ws-a"].unshift("s-new");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(release).not.toBeNull();
    expect(list.cursors).toEqual([undefined, "2", undefined]);
    fireEvent.click(screen.getByRole("button", { name: "Loading more…" }));
    await flush(50);
    expect(list.cursors).toEqual([undefined, "2", undefined]);
    act(() => release?.());
    await flush(100);
    expect(list.cursors).toEqual([undefined, "2", undefined, "2"]);
    expect(listed()).toContain("Conversation s-new");
  });

  it("does not search on while the moved list is read again", async () => {
    const lists = { "ws-a": ["s-0", "s-1", "s-2", "s-3", "s-4", "s-5"] };
    const list = pagedSessions(lists);
    let release: (() => void) | null = null;
    const handler: FixtureHandler = (params, emit, options) => {
      const n = list.cursors.length;
      // A conversation is started just before the search reads the second page.
      if (n === 1) lists["ws-a"].unshift("s-new");
      if (n !== 2) return list.handler(params, emit, options);
      const answer = list.handler(params, emit, options);
      return new Promise((resolve) => {
        release = () => resolve(answer);
      });
    };
    setup("/chat/s-5", handler);
    await flush(200);
    expect(release).not.toBeNull();
    expect(list.cursors).toEqual([undefined, "2", undefined]);
    act(() => release?.());
    await flush(300);
    expect(await screen.findByRole("heading", { name: "Conversation s-5" })).toBeTruthy();
    expect(list.cursors.slice(0, 4)).toEqual([undefined, "2", undefined, "2"]);
  });

  it("does not read the list again when the next page only adds new conversations", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(list.cursors).toEqual([undefined, "2"]);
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

  it("does not read the loaded pages again when a further page fails, so its notice stays", async () => {
    // The server lists s-1 on two pages, so the second page repeats it each time it is read.
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-1", "s-2", "s-3"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(list.cursors).toEqual([undefined, "2", undefined, "2"]);
    list.fail.add("4");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(3_000);
    // Only the failed page was asked for (with its one automatic retry); nothing from the top.
    expect(list.cursors.slice(4).length).toBeGreaterThan(0);
    expect(list.cursors.slice(4).every((c) => c === "4")).toBe(true);
    expect(screen.getByText(/^Couldn't load more conversations\./)).toBeTruthy();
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
    // Not reported missing, nor asked to pick, while the rest of the list is still being read.
    expect(screen.queryByText("This room isn't available")).toBeNull();
    expect(screen.queryByText("Pick a conversation")).toBeNull();
    expect(screen.getByText("Opening this conversation…")).toBeTruthy();
    act(() => release?.());
    await flush(50);
    expect(await screen.findByRole("heading", { name: "Conversation s-4" })).toBeTruthy();
    expect(list.cursors).toEqual([undefined, "2", "4"]);
    expect(screen.queryByText("This room isn't available")).toBeNull();
  });

  it("looks through a few pages for a linked conversation, then lets the person keep looking", async () => {
    const keys = Array.from({ length: 24 }, (_, i) => `s-${i}`);
    const list = pagedSessions({ "ws-a": keys });
    setup("/chat/s-20", list.handler);
    await flush(300);
    expect(list.cursors).toEqual([undefined, "2", "4", "6", "8"]);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep looking" }));
    await flush(300);
    expect(list.cursors.slice(5)).toEqual(["10", "12", "14", "16"]);
    fireEvent.click(screen.getByRole("button", { name: "Keep looking" }));
    await flush(300);
    expect(await screen.findByRole("heading", { name: "Conversation s-20" })).toBeTruthy();
    expect(list.cursors.at(-1)).toBe("20");
  });

  for (const compact of [false, true]) {
    it(`explains a page that failed while looking for a linked conversation, with its retry in place${compact ? " (narrow)" : ""}`, async () => {
      const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3", "s-4"] });
      list.fail.add("2");
      setup("/chat/s-4", list.handler, compact);
      await flush(3_000);
      const reads = list.cursors.length;
      // In the main pane, which narrow windows show without the list.
      const main = document.querySelector<HTMLElement>(".cv-main");
      expect(main && within(main).getByText(/^Couldn't load more conversations\./)).toBeTruthy();
      expect(screen.queryByText("Opening this conversation…")).toBeNull();
      expect(screen.queryByText("Pick a conversation")).toBeNull();
      // A failed page is not read again on its own.
      await flush(3_000);
      expect(list.cursors.length).toBe(reads);
      list.fail.clear();
      fireEvent.click(within(main!).getByRole("button", { name: "Try again" }));
      await flush(200);
      expect(await screen.findByRole("heading", { name: "Conversation s-4" })).toBeTruthy();
    });
  }

  it("keeps focus on Show more's place: the retry when it fails, the last conversation when the list ends", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"] });
    list.fail.add("2");
    setup("/chat/s-0", list.handler);
    await flush(50);
    const more = screen.getByRole("button", { name: "Show more" });
    more.focus();
    fireEvent.click(more);
    // Still focusable while it reads.
    expect(more.hasAttribute("disabled")).toBe(false);
    await flush(3_000);
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(document.activeElement).toBe(retry);
    list.fail.clear();
    fireEvent.click(retry);
    // A browser blurs the retry towards nothing as it goes away.
    fireEvent.focusOut(retry, { relatedTarget: null });
    await flush(200);
    expect(listed()).toHaveLength(4);
    expect(document.activeElement?.textContent).toBe("Conversation s-3");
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
    // The open conversation belongs to the last workspace: the new list is read from its first
    // page (never from where the last one stopped) and is not searched for it.
    expect(list.cursors.slice(before)).toEqual([undefined]);
    expect(listed()).toEqual(["Conversation b-0", "Conversation b-1"]);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
    // The person can still ask to look through the rest.
    fireEvent.click(screen.getByRole("button", { name: "Keep looking" }));
    await flush(100);
    expect(list.cursors.slice(before)).toEqual([undefined, "2"]);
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

  it("reads no further page of a cached list on a switch to its workspace", async () => {
    const list = pagedSessions({ "ws-a": ["s-0", "s-1", "s-2", "s-3"], "ws-b": ["b-0", "b-1", "b-2"] });
    setup("/chat/s-0", list.handler);
    await flush(50);
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-b", name: "B" }));
    await flush(100);
    fireEvent.click(screen.getByRole("link", { name: "Conversation b-0" }));
    await flush(100);
    const before = list.cursors.length;
    // The list of the first workspace is still cached, with more pages, and the open
    // conversation is not on it: it belongs to the last workspace, so it is not searched for.
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-a", name: "A" }));
    await flush(200);
    expect(list.cursors.slice(before)).not.toContain("2");
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
  });
});
