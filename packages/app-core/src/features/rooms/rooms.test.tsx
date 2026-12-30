// @vitest-environment jsdom
import {
  type CapabilityMap,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  NoAnswerError,
  RpcError,
} from "@dewee/core";
import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import Chat from "../../screens/chat";
import NewRoom from "../../screens/new-room";
import NativeRoom from "../../screens/room";
import Thread from "../../screens/thread";
import { useSession } from "../../shell/session";
import { draftCount } from "../conversation/drafts";

const room = {
  id: "room-1",
  kind: "room",
  name: "Launch",
  role: "owner",
  version: 1,
  status: "active",
  policy_epoch: 1,
  last_public_seq: 1,
  last_read_public_seq: 1,
  new_member_history: "last_20",
  returning_member_history: "none",
};
const users = [
  { user_id: "me", name: "Minh" },
  { user_id: "lan", name: "Lan" },
  { user_id: "an", name: "An" },
];
const agents = [
  { agent_key: "writer", name: "Writer" },
  { agent_key: "editor", name: "Editor" },
];
const message = {
  id: "m1",
  room_id: "room-1",
  body_md: "Ship today?",
  sender_kind: "human",
  sender_user_id: "lan",
  visibility: "public",
  public_seq: 1,
  created_at: "2026-12-28T02:00:00Z",
};
const page = { messages: [message], policy_epoch: 1, snapshot_cursor: "c1", last_public_seq: 1 };
const metadata = { room, members: users.map((u) => ({ ...u, role: u.user_id === "me" ? "owner" : "member" })), agents };
const sync = { events: [], policy_epoch: 1, next_cursor: "c1", has_more: false };

function renderRoom(
  path: string,
  handlers: Record<string, FixtureHandler> = {},
  platform: "web" | "desktop" = "web",
  features: CapabilityMap = {},
) {
  useSession.getState().setSession({ id: "me", name: "Minh" }, { id: "ws", name: "Studio" });
  const router = createMemoryRouter(
    [
      { path: "/chat", element: <Chat /> },
      { path: "/inbox", element: <div /> },
      { path: "/rooms/new", element: <NewRoom /> },
      { path: "/rooms/:roomId", element: <NativeRoom /> },
      { path: "/dm/:peerId?", element: <Thread /> },
    ],
    { initialEntries: [path] },
  );
  const transport = createFixtureTransport({
    "agents.list": () => agents.map((a) => ({ name: a.name, id: a.agent_key })),
    "sessions.list": () => [],
    "collab.directory": () => ({ users, self_user_id: "me" }),
    "collab.list": () => ({ rooms: [room], self_user_id: "me" }),
    "collab.get": () => metadata,
    "collab.messages": () => page,
    "collab.sync": () => sync,
    "collab.read": () => ({ ok: true }),
    ...handlers,
  });
  render(
    <RuntimeProvider
      runtime={{
        platform,
        transport,
        demo: false,
        preferences: createPreferences(memoryStorage(), "en"),
        capabilities: createCapabilities({ chat: "live", rooms: "live", "direct-messages": "live", "room-agents": "live", ...features }),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}
afterEach(() => {
  cleanup();
  // Drafts outlive a screen; a scope change drops them, so no test reads another's.
  useSession.getState().setSession({ id: "next", name: "Next" }, { id: "ws", name: "Studio" });
});
const button = (name: string) => screen.getByRole("button", { name });
const body = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(body(), { target: { value } });

describe.each(["web", "desktop"] as const)("native rooms on %s", (platform) => {
  it("creates a room with two people and two agents by name", async () => {
    const members: string[] = [];
    const add: FixtureHandler = (params) => {
      members.push(Object.values(params as Record<string, string>)[1]!);
      return { ok: true };
    };
    const create = vi.fn((_params: unknown) => ({ room }));
    renderRoom("/rooms/new", { "collab.create": create, "collab.add_member": add, "collab.add_agent": add }, platform);
    await screen.findByText("Writer");
    type("Launch");
    for (const name of ["Lan", "An", "Writer", "Editor"]) fireEvent.click(screen.getByText(name));
    fireEvent.click(button("Create a group"));
    await screen.findByText("Ship today?");
    expect(create.mock.calls[0]?.[0]).toEqual({ name: "Launch", visibility: "private" });
    expect(members).toEqual(["lan", "an", "writer", "editor"]);
  });
  it("routes agent mentions and replies while sending private text only to chosen people", async () => {
    const send = vi.fn((args: unknown) => ({ message: { ...message, ...(args as object), id: "m2", sender_user_id: "me" } }));
    renderRoom("/rooms/room-1", { "collab.send": send }, platform);
    await screen.findByText("Ship today?");
    fireEvent.click(button("Reply"));
    fireEvent.click(button("@Writer"));
    fireEvent.click(button("@Editor"));
    type(`${body().value}Review this`);
    fireEvent.keyDown(body(), { key: "Enter", isComposing: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(button("Send"));
    await waitFor(() => expect(body().value).toBe(""));
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      room_id: "room-1",
      body_md: "@writer @editor Review this",
      reply_to_message_id: "m1",
      visibility: "public",
    });
    fireEvent.click(button("Everyone in the room"));
    fireEvent.click(screen.getByRole("checkbox", { name: "An" }));
    type("For you");
    fireEvent.click(button("Send"));
    await waitFor(() => expect(body().value).toBe(""));
    expect(send.mock.calls[1]?.[0]).toMatchObject({ visibility: "addressed_private", recipient_user_ids: ["an"], body_md: "For you" });
  });
  it("opens the canonical DM without creating an agent session", async () => {
    const dm = { ...room, kind: "dm", name: "", dm_peer_user_id: "lan" };
    const start = vi.fn((_params: unknown) => ({ room: dm }));
    renderRoom("/dm", { "collab.dm": start, "collab.get": () => ({ ...metadata, room: dm, agents: [] }) }, platform);
    fireEvent.click(await screen.findByText("Lan"));
    fireEvent.click(button("Direct message"));
    await screen.findByText("Ship today?");
    expect(start.mock.calls[0]?.[0]).toEqual({ user_id: "lan" });
    expect(screen.queryByRole("button", { name: "Members" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Lan" })).toBeTruthy();
  });
});

it("re-reads on a lost acknowledgement before retrying with the original key", async () => {
  const send = vi.fn((args: unknown) => {
    if (send.mock.calls.length === 1) throw new NoAnswerError();
    return { message: { ...message, ...(args as object), sender_user_id: "me" } };
  });
  const history = vi.fn(() => page);
  renderRoom("/rooms/room-1", { "collab.send": send, "collab.messages": history });
  await screen.findByText("Ship today?");
  type("May be delivered");
  fireEvent.click(button("Send"));
  fireEvent.click(await screen.findByRole("button", { name: "Check and retry" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(history).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]?.[0]).toEqual(send.mock.calls[1]?.[0]);
});
it("clears visible messages and composer on loss of membership", async () => {
  renderRoom("/rooms/room-1", {
    "collab.sync": () => {
      throw new RpcError({ code: "NOT_FOUND", message: "hidden" });
    },
  });
  await screen.findByText("Ship today?");
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.queryByText("Ship today?")).toBeNull());
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("hidden")).toBeNull();
});
describe.each(["web", "desktop"] as const)("room re-entry on %s", (platform) => {
  it("opens fresh history from the returning room link without leaving its route", async () => {
    let membership: "original" | "removed" | "returned" = "original";
    const returningRoom = { ...room, policy_epoch: 2, last_public_seq: 2, last_read_public_seq: 2 };
    const returnedPage = {
      ...page,
      policy_epoch: 2,
      snapshot_cursor: "c2",
      last_public_seq: 2,
      messages: [{ ...message, id: "m2", public_seq: 2, body_md: "Welcome back" }],
    };
    const requireMembership = () => {
      if (membership === "removed") throw new RpcError({ code: "NOT_FOUND", message: "hidden" });
    };
    const list = vi.fn(() => ({
      rooms: membership === "removed" ? [] : [membership === "returned" ? returningRoom : room],
      self_user_id: "me",
    }));
    const get = vi.fn((_args: unknown) => {
      requireMembership();
      return membership === "returned" ? { ...metadata, room: returningRoom } : metadata;
    });
    const history = vi.fn((_args: unknown) => {
      requireMembership();
      return membership === "returned" ? returnedPage : page;
    });
    const router = renderRoom(
      "/rooms/room-1",
      {
        "collab.list": list,
        "collab.get": get,
        "collab.messages": history,
        "collab.sync": () => {
          requireMembership();
          return membership === "returned" ? { ...sync, policy_epoch: 2, next_cursor: "c2" } : sync;
        },
      },
      platform,
    );
    const refreshList = () =>
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
    const roomLink = () => screen.queryByRole("link", { name: "Launch" });
    try {
      await screen.findByText("Ship today?");
      await screen.findByRole("link", { name: "Launch" });
      membership = "removed";
      fireEvent(document, new Event("visibilitychange"));
      await screen.findByText(/Can't open this conversation/);
      await waitFor(() => expect(roomLink()).toBeNull());
      expect(screen.queryByText("Ship today?")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(router.state.location.pathname).toBe("/rooms/room-1");

      // A later list refresh while still removed must not keep attempting to open the room.
      const listReads = list.mock.calls.length;
      const deniedReads = history.mock.calls.length;
      fireEvent.keyDown(window, { key: "|", code: "Backslash", ctrlKey: true, shiftKey: true });
      expect(router.state.location.search).toBe("");
      refreshList();
      await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(listReads));
      expect(history).toHaveBeenCalledTimes(deniedReads);
      expect(roomLink()).toBeNull();

      membership = "returned";
      refreshList();
      const link = await screen.findByRole("link", { name: "Launch" });
      expect(link.getAttribute("href")).toBe("/rooms/room-1");
      expect(router.state.location.pathname).toBe("/rooms/room-1");
      expect(screen.queryByText("Ship today?")).toBeNull();
      fireEvent.click(link);
      await screen.findByText("Welcome back");
      expect(router.state.location.pathname).toBe("/rooms/room-1");
      expect(screen.queryByText("Ship today?")).toBeNull();
      expect(body()).toBeTruthy();
      expect(get.mock.calls.length).toBeGreaterThan(1);
      expect(history.mock.calls.length).toBeGreaterThan(deniedReads);
      expect(history.mock.lastCall?.[0]).toEqual({ room_id: "room-1" });
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("checks again only on request when the room is still denied, then opens once allowed", async () => {
    vi.useFakeTimers();
    const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    let allowed = false;
    const history = vi.fn(() => {
      if (!allowed) throw new RpcError({ code: "PERMISSION_DENIED", message: "hidden", details: { relay_code: "forbidden" } });
      return page;
    });
    try {
      renderRoom("/rooms/room-1", { "collab.messages": history, "collab.list": () => ({ rooms: [], self_user_id: "me" }) }, platform);
      await flush(50);
      expect(history).toHaveBeenCalledTimes(1);
      fireEvent.click(button("Check again"));
      await flush(50);
      expect(history).toHaveBeenCalledTimes(2);
      expect(button("Check again")).toBeTruthy();
      expect(screen.queryByText("Ship today?")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();

      fireEvent(document, new Event("visibilitychange"));
      await flush(31000);
      expect(history).toHaveBeenCalledTimes(2);

      allowed = true;
      fireEvent.click(button("Check again"));
      await flush(50);
      expect(history).toHaveBeenCalledTimes(3);
      expect(screen.getByText("Ship today?")).toBeTruthy();
      expect(body()).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it.each([
    ["scope_required", "PERMISSION_DENIED"],
    ["membership_suspended", "TENANT_ACCESS_REVOKED"],
  ])("does not re-open after a %s denial on the workspace", async (relayCode, code) => {
    vi.useFakeTimers();
    const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const history = vi.fn(() => page);
    const syncRoom = vi.fn(() => {
      throw new RpcError({ code, message: "hidden", details: { relay_code: relayCode } });
    });
    try {
      renderRoom("/rooms/room-1", { "collab.messages": history, "collab.sync": syncRoom }, platform);
      await flush(50);
      expect(screen.getByText("Ship today?")).toBeTruthy();
      fireEvent(document, new Event("visibilitychange"));
      await flush(50);
      expect(syncRoom).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Ship today?")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.queryByRole("button", { name: /Check again|Try again/ })).toBeNull();

      // A still-listed room must not lead the halted reader to start over.
      fireEvent.click(screen.getByRole("link", { name: "Launch" }));
      fireEvent(document, new Event("visibilitychange"));
      await flush(31000);
      expect(history).toHaveBeenCalledTimes(1);
      expect(syncRoom).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Ship today?")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
});

it("shows the server's unread count alongside existing chat entry points", async () => {
  renderRoom("/chat", { "collab.list": () => ({ rooms: [{ ...room, last_public_seq: 5 }], self_user_id: "me" }) });
  expect(await screen.findByText("4 unread")).toBeTruthy();
  expect(screen.getByRole("link", { name: "New room" }).getAttribute("href")).toBe("/rooms/new");
  expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/chat/new");
});

const result = {
  ...message,
  sender_kind: "agent",
  sender_user_id: undefined,
  sender_agent_key: "writer",
  visibility: "addressed_private",
  phase: "completed",
  task_id: "task-1",
  body_md: "Draft for your review",
};

it("accepts a completed private result once and displays its private receipt", async () => {
  const accept = vi.fn((_args: unknown) => ({ ok: true }));
  const receipt = { ...result, id: "receipt", phase: "accepted", body_md: "Confirmed." };
  renderRoom("/rooms/room-1", {
    "collab.messages": () => ({ ...page, messages: [result, { ...result, id: "progress", task_id: "task-2", visibility: "public" }] }),
    "collab.accept": accept,
    "collab.sync": () => ({ ...sync, events: [{ type: "collab.message.created", event_id: "e1", message: receipt }] }),
  });
  await screen.findByText("Draft for your review");
  expect(screen.getByRole("link", { name: "Open task" }).getAttribute("href")).toBe("/tasks/task-1");
  fireEvent.click(button("Accept result"));
  await screen.findByText("You accepted this result.");
  expect(accept).toHaveBeenCalledTimes(1);
  expect(accept.mock.calls[0]?.[0]).toEqual({ room_id: room.id, task_id: "task-1" });
  expect(screen.queryByRole("button", { name: "Accept result" })).toBeNull();
});

it("opens the requester's interaction case with a safe return to the original room", async () => {
  const router = renderRoom("/rooms/room-1", {
    "collab.messages": () => ({ ...page, messages: [{ ...result, phase: "needs_approval", approval_id: "case-1" }] }),
  });
  const link = await screen.findByRole("link", { name: "Review in Inbox" });
  expect(link.getAttribute("href")).toBe("/inbox?from=%2Frooms%2Froom-1");
  fireEvent.click(link);
  await waitFor(() => expect(router.state.location.state).toMatchObject({ workScope: "ws:me", openCase: "case-1" }));
});

it.each(["relayCode", "relay_code"])("replaces stale history for an expired %s cursor", async (key) => {
  let expired = false;
  renderRoom("/rooms/room-1", {
    "collab.messages": () => (expired ? { ...page, messages: [{ ...message, id: "later", body_md: "Current history" }] } : page),
    "collab.sync": () => {
      expired = true;
      throw new RpcError({ code: "UNAVAILABLE", message: "", details: { [key]: "cursor_expired" } });
    },
  });
  await screen.findByText("Ship today?");
  fireEvent(document, new Event("visibilitychange"));
  await screen.findByText("Current history");
  expect(screen.queryByText("Ship today?")).toBeNull();
});

it("replaces deleted messages and their previews without leaving any result or reply actions", async () => {
  const output = { ...result, id: "private", trace_id: "trace", approval_id: "case", reply_to_message_id: message.id };
  const messages = [output, message];
  renderRoom("/rooms/room-1", {
    "collab.messages": () => ({ ...page, messages }),
    "collab.sync": () => ({
      ...sync,
      events: messages.map((m) => ({ type: "collab.message.created", event_id: m.id, message: { ...m, body_md: "" } })),
    }),
  });
  await screen.findByText("Draft for your review");
  expect(button("Reply")).toBeTruthy();
  expect(button("Accept result")).toBeTruthy();
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.getAllByText("This message was removed.")).toHaveLength(2));
  expect(screen.queryByText(/Ship today|Draft for your review/)).toBeNull();
  for (const name of ["Reply", "Open replies", "Accept result"]) expect(screen.queryByRole("button", { name })).toBeNull();
  for (const name of ["Open task", "Review in Inbox", "View activity"]) expect(screen.queryByRole("link", { name })).toBeNull();
});

it("keeps a draft with its audience and reply while the person looks elsewhere", async () => {
  const router = renderRoom("/rooms/room-1");
  await screen.findByText("Ship today?");
  fireEvent.click(button("Reply"));
  fireEvent.click(button("Everyone in the room"));
  fireEvent.click(screen.getByRole("checkbox", { name: "An" }));
  type("Only for An");
  const composer = body();
  fireEvent.click(screen.getByRole("link", { name: "Launch" }));
  expect(body()).toBe(composer);
  expect(body().value).toBe("Only for An");
  await router.navigate("/chat");
  await router.navigate("/rooms/room-1");
  await screen.findByText("Ship today?");
  await waitFor(() => expect(body().value).toBe("Only for An"));
  expect(button("Private").getAttribute("aria-expanded")).toBe("true");
  expect((screen.getByRole("checkbox", { name: "An" }) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText(/Replying to Lan/)).toBeTruthy();
});

it("offers a checked retry, not a second send, after leaving an unconfirmed message", async () => {
  const send = vi.fn((_args: unknown) => {
    throw new NoAnswerError();
  });
  const router = renderRoom("/rooms/room-1", { "collab.send": send });
  await screen.findByText("Ship today?");
  type("Once only");
  fireEvent.click(button("Send"));
  await screen.findByRole("button", { name: "Check and retry" });
  await router.navigate("/chat");
  await router.navigate("/rooms/room-1");
  await screen.findByText("Ship today?");
  expect(body().readOnly).toBe(true);
  fireEvent.click(button("Check and retry"));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
});

/** A send that answers only when the test says so. */
function heldSend() {
  let answer: (value: unknown) => void = () => {};
  let refuse: (error: unknown) => void = () => {};
  let args: object = {};
  const send = vi.fn((params: unknown) => {
    args = params as object;
    return new Promise((resolve, reject) => {
      answer = resolve;
      refuse = reject;
    });
  });
  return {
    send,
    accept: () => answer({ message: { ...message, ...args, id: "m2", sender_user_id: "me" } }),
    forbid: (code = "PERMISSION_DENIED") => refuse(new RpcError({ code, message: "no" })),
  };
}
const elsewhereAndBack = async (router: ReturnType<typeof renderRoom>) => {
  await router.navigate("/chat");
  await router.navigate("/rooms/room-1");
  await screen.findByText("Ship today?");
};

it.each(["before", "after"])("keeps refused words editable when the refusal arrives %s coming back", async (when) => {
  const held = heldSend();
  const router = renderRoom("/rooms/room-1", { "collab.send": held.send });
  await screen.findByText("Ship today?");
  fireEvent.click(button("Everyone in the room"));
  fireEvent.click(screen.getByRole("checkbox", { name: "An" }));
  type("Only for An");
  fireEvent.click(button("Send"));
  await waitFor(() => expect(held.send).toHaveBeenCalled());
  await router.navigate("/chat");
  if (when === "before") held.forbid();
  await router.navigate("/rooms/room-1");
  await screen.findByText("Ship today?");
  if (when === "after") {
    expect(body().readOnly).toBe(true);
    held.forbid();
  }
  await waitFor(() => expect(body().readOnly).toBe(false));
  expect(body().value).toBe("Only for An");
  expect(button("Private").getAttribute("aria-expanded")).toBe("true");
  expect(screen.queryByRole("button", { name: "Check and retry" })).toBeNull();
  // The words are back to edit, and the composer says they never went.
  expect(screen.getByRole("alert").textContent).toContain("Message not sent");
  // The notice stays until the words are changed.
  await elsewhereAndBack(router);
  expect(screen.getByRole("alert").textContent).toContain("Message not sent");
  type("Only for An, again");
  await elsewhereAndBack(router);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["@Writer", "Quote"])("drops the not-sent notice once %s changes the words", async (name) => {
  renderRoom("/rooms/room-1", {
    "collab.send": () => {
      throw new RpcError({ code: "INVALID_REQUEST", message: "refused" });
    },
  });
  await screen.findByText("Ship today?");
  type("Try this");
  fireEvent.click(button("Send"));
  expect((await screen.findByRole("alert")).textContent).toContain("Message not sent");
  // Quote is paused until the send has ended.
  await waitFor(() => expect((button(name) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button(name));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it.each(["before", "after"])("forgets a message stored %s coming back", async (when) => {
  const held = heldSend();
  const router = renderRoom("/rooms/room-1", { "collab.send": held.send });
  await screen.findByText("Ship today?");
  type("Delivered");
  fireEvent.click(button("Send"));
  await waitFor(() => expect(held.send).toHaveBeenCalled());
  await router.navigate("/chat");
  expect(draftCount()).toBe(1);
  if (when === "before") {
    held.accept();
    await waitFor(() => expect(draftCount()).toBe(0));
  }
  await router.navigate("/rooms/room-1");
  await screen.findByText("Ship today?");
  if (when === "after") held.accept();
  await waitFor(() => expect(draftCount()).toBe(0));
  await waitFor(() => expect(body().value).toBe(""));
});

it("does not keep refused words as unconfirmed when the person leaves after seeing the refusal", async () => {
  const held = heldSend();
  const router = renderRoom("/rooms/room-1", { "collab.send": held.send });
  await screen.findByText("Ship today?");
  type("Try later");
  fireEvent.click(button("Send"));
  await waitFor(() => expect(held.send).toHaveBeenCalled());
  // A refusal that leaves the composer in place; a denial reloads the room.
  held.forbid("INVALID_REQUEST");
  await screen.findByRole("alert");
  await elsewhereAndBack(router);
  expect(body().readOnly).toBe(false);
  expect(body().value).toBe("Try later");
});

it("formats the room message from the toolbar and the keyboard", async () => {
  renderRoom("/rooms/room-1");
  await screen.findByText("Ship today?");
  type("now");
  body().setSelectionRange(0, 3);
  fireEvent.click(button("Aa, Text formatting"));
  fireEvent.click(button("Bold"));
  expect(body().value).toBe("**now**");
  fireEvent.keyDown(body(), { key: "b", ctrlKey: true });
  expect(body().value).toBe("now");
});

const answer = {
  ...message,
  id: "m2",
  body_md: "Yes",
  sender_user_id: "an",
  reply_to_message_id: "m1",
  thread_root_id: "m1",
  public_seq: 2,
};

it("jumps to a reply's parent, reading older pages until it is there", async () => {
  const history = vi.fn((args: unknown) =>
    (args as { cursor?: string }).cursor ? { ...page, messages: [message] } : { ...page, messages: [answer], next_cursor: "older" },
  );
  renderRoom("/rooms/room-1", { "collab.messages": history });
  fireEvent.click(await screen.findByRole("button", { name: "Reply to an earlier message" }));
  const row = (await screen.findByText("Ship today?", { selector: "p" })).closest("li")!;
  await waitFor(() => expect(row.getAttribute("aria-current")).toBe("true"));
  expect(document.activeElement).toBe(row);
});

it("says so when a reply's parent cannot be had", async () => {
  renderRoom("/rooms/room-1", { "collab.messages": () => ({ ...page, messages: [answer] }) });
  fireEvent.click(await screen.findByRole("button", { name: "Reply to an earlier message" }));
  expect(await screen.findByText(/Can't find that message here/)).toBeTruthy();
});

it("opens a thread beside the room and answers into it", async () => {
  const send = vi.fn((args: unknown) => ({ message: { ...message, ...(args as object), id: "m3", sender_user_id: "me" } }));
  const router = renderRoom("/rooms/room-1", {
    "collab.messages": () => ({ ...page, messages: [answer, message] }),
    "collab.send": send,
  });
  await screen.findByText("Yes");
  fireEvent.click(button("Open replies"));
  const drawer = within(await screen.findByRole("complementary", { name: "Replies" }));
  // The room stays readable beside its thread.
  expect(screen.getAllByText("Yes")).toHaveLength(2);
  const box = drawer.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "In the thread" } });
  fireEvent.click(drawer.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(box.value).toBe(""));
  expect(send.mock.calls[0]?.[0]).toMatchObject({ body_md: "In the thread", reply_to_message_id: "m1" });
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(router.state.location.search).toBe(""));
  expect(screen.queryByRole("complementary", { name: "Replies" })).toBeNull();
});

it("quotes a message without calling its agents again", async () => {
  renderRoom("/rooms/room-1", { "collab.messages": () => ({ ...page, messages: [{ ...message, body_md: "@writer ship it" }] }) });
  await screen.findByRole("button", { name: "Quote" });
  fireEvent.click(button("Quote"));
  await waitFor(() => expect(body().value).toBe("> @\u2060writer ship it\n\n"));
  expect(screen.getByText(/Replying to Lan/)).toBeTruthy();
});

it("finds words in the loaded room messages, forgiving Vietnamese marks", async () => {
  renderRoom("/rooms/room-1", { "collab.messages": () => ({ ...page, messages: [{ ...message, body_md: "Gửi hôm nay" }] }) });
  await screen.findByText("Gửi hôm nay");
  fireEvent.click(button("Find in this conversation"));
  fireEvent.change(screen.getByRole("textbox", { name: "Find in this conversation" }), { target: { value: "gui hom" } });
  expect(await screen.findByText("1 of 1")).toBeTruthy();
});

it("copies the selected messages in order, saying which were private", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const secret = { ...message, id: "m2", body_md: "Just us", visibility: "addressed_private", public_seq: undefined };
  renderRoom("/rooms/room-1", { "collab.messages": () => ({ ...page, messages: [secret, message] }) });
  await screen.findByText("Just us");
  fireEvent.click(button("Select messages to copy"));
  for (const box of screen.getAllByRole("checkbox", { name: /^Select message from/ })) fireEvent.click(box);
  fireEvent.click(button("Copy"));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const copied = writeText.mock.calls[0]![0];
  expect(copied).toMatch(/Ship today\?[\s\S]*Just us/);
  expect(copied).toContain("Lan (Private)");
});

it("says in a copy that a selected message was removed", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  renderRoom("/rooms/room-1", { "collab.messages": () => ({ ...page, messages: [{ ...message, body_md: "" }] }) });
  await screen.findByText("This message was removed.");
  fireEvent.click(button("Select messages to copy"));
  fireEvent.click(screen.getByRole("checkbox", { name: /^Select message from/ }));
  fireEvent.click(button("Copy"));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  expect(writeText.mock.calls[0]![0]).toContain("This message was removed.");
});

it("copies a message link in the browser, and opening it goes to that message", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  renderRoom("/rooms/room-1");
  await screen.findByText("Ship today?");
  fireEvent.click(button("Copy link"));
  await screen.findByText(/Link copied/);
  expect(writeText.mock.calls[0]![0]).toBe(`${window.location.origin}/rooms/room-1?message=m1`);
  cleanup();
  renderRoom("/rooms/room-1?message=m1");
  const row = (await screen.findByText("Ship today?")).closest("li")!;
  await waitFor(() => expect(row.getAttribute("aria-current")).toBe("true"));
});

it("offers no web link to copy in the desktop app", async () => {
  renderRoom("/rooms/room-1", {}, "desktop");
  await screen.findByText("Ship today?");
  expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
});

const status = {
  ...message,
  id: "a1",
  sender_kind: "agent",
  sender_user_id: "",
  sender_agent_key: "writer",
  body_md: "Raw server sentence",
  phase: "completed",
  reply_to_message_id: "m1",
  public_seq: 2,
};
const human = (id: string, body_md: string, more: object = {}) => ({ ...message, id, body_md, ...more });
/** Messages as the wire lists them: newest first. */
const room_with = (...messages: object[]) => ({ "collab.messages": () => ({ ...page, messages: [...messages].reverse() }) });
const echo = () => vi.fn((args: unknown) => ({ message: { ...message, ...(args as object), id: "sent", sender_user_id: "me" } }));
const drawerOf = async () => within(await screen.findByRole("complementary", { name: "Replies" }));
const post = (drawer: Awaited<ReturnType<typeof drawerOf>>, value: string) => {
  fireEvent.change(drawer.getByRole("textbox", { name: /^Reply in this thread/ }), { target: { value } });
  fireEvent.click(drawer.getByRole("button", { name: "Send" }));
};

it("does not call the agent for talk in a thread that starts at its message", async () => {
  const send = echo();
  const reply = human("m2", "Thanks", { reply_to_message_id: "a1", thread_root_id: "a1" });
  renderRoom("/rooms/room-1?thread=a1", { ...room_with(message, status, reply), "collab.send": send });
  const drawer = await drawerOf();
  post(drawer, "lunch anyone?");
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(send.mock.calls[0]?.[0]).toMatchObject({ reply_to_message_id: "m2" });
  expect(drawer.queryByText(/asks Writer to answer/)).toBeNull();
});

it("asks before answering an agent when nobody has written in its thread", async () => {
  const send = echo();
  renderRoom("/rooms/room-1?thread=a1", { ...room_with(message, status), "collab.send": send });
  const drawer = await drawerOf();
  expect(drawer.queryByRole("textbox")).toBeNull();
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  expect(drawer.getByText("Replying asks Writer to answer.")).toBeTruthy();
  fireEvent.click(drawer.getByRole("button", { name: "Cancel" }));
  expect(drawer.queryByRole("textbox")).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("keeps the composer and its focus after sending in a thread only an agent has written in", async () => {
  // The feed does not have the sent message yet.
  const send = echo();
  renderRoom("/rooms/room-1?thread=a1", { ...room_with(message, status), "collab.send": send });
  const drawer = await drawerOf();
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  const box = drawer.getByRole("textbox") as HTMLTextAreaElement;
  post(drawer, "Once more");
  await waitFor(() => expect(box.value).toBe(""));
  expect(send.mock.calls[0]?.[0]).toMatchObject({ reply_to_message_id: "a1" });
  expect(drawer.getByRole("textbox")).toBe(box);
  expect(document.activeElement).toBe(box);
  expect(drawer.queryByRole("button", { name: "Reply and ask Writer" })).toBeNull();
  // What is written next answers the person's own message, so it does not call the agent.
  post(drawer, "and this");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]?.[0]).toMatchObject({ reply_to_message_id: "sent" });
});

/** A room whose sends are stored privately, and reach the feed only once `deliver` is called. */
function privateSends() {
  let stored: object | undefined;
  let delivered = false;
  let answer = () => {};
  const send = vi.fn((args: unknown) => {
    stored = { ...message, ...(args as object), id: "sent", sender_user_id: "me", public_seq: undefined };
    return new Promise<object>((resolve) => {
      answer = () => resolve({ message: stored });
    }) as never;
  });
  const events = () => (delivered && stored ? [{ event_id: "e1", type: "collab.message.created", message: stored }] : []);
  return {
    handlers: { ...room_with(message, status), "collab.send": send, "collab.sync": () => ({ ...sync, events: events() }) },
    send,
    deliver: () => {
      delivered = true;
      answer();
    },
  };
}
const whisper = (drawer: Awaited<ReturnType<typeof drawerOf>>, value: string) => {
  fireEvent.click(drawer.getByRole("button", { name: "Everyone in the room" }));
  fireEvent.click(drawer.getByRole("checkbox", { name: "An" }));
  post(drawer, value);
};

it("keeps the composer after a private send in a thread only an agent has written in", async () => {
  const held = privateSends();
  renderRoom("/rooms/room-1?thread=a1", held.handlers);
  const drawer = await drawerOf();
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  const box = drawer.getByRole("textbox") as HTMLTextAreaElement;
  whisper(drawer, "Between us");
  await waitFor(() => expect(held.send).toHaveBeenCalled());
  held.deliver();
  // The feed now has the private message, which nothing can answer.
  await drawer.findByText("Between us", { selector: "p" });
  expect(drawer.getByRole("textbox")).toBe(box);
  expect(box.value).toBe("");
  expect(document.activeElement).toBe(box);
  // The next private words answer the first message, not the private one.
  post(drawer, "and this");
  await waitFor(() => expect(held.send).toHaveBeenCalledTimes(2));
  expect(held.send.mock.calls[1]?.[0]).toMatchObject({ reply_to_message_id: "a1", visibility: "addressed_private" });
  held.deliver();
  await waitFor(() => expect(box.value).toBe(""));
  // Public again: the agent is called only once the person asks for it.
  fireEvent.click(drawer.getByRole("button", { name: "Private" }));
  fireEvent.change(box, { target: { value: "To all" } });
  expect((drawer.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(box, { key: "Enter" });
  expect(held.send).toHaveBeenCalledTimes(2);
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  expect(drawer.getByText("Replying asks Writer to answer.")).toBeTruthy();
  expect((drawer.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
});

it.each(["public", "private"])("keeps the composer when the person comes back while a %s send is in flight", async (audience) => {
  let answer = () => {};
  const send = vi.fn((args: unknown) => {
    const stored = { ...message, ...(args as object), id: "sent", sender_user_id: "me", public_seq: audience === "public" ? 3 : undefined };
    return new Promise<object>((resolve) => {
      answer = () => resolve({ message: stored });
    }) as never;
  });
  const router = renderRoom("/rooms/room-1?thread=a1", { ...room_with(message, status), "collab.send": send });
  let drawer = await drawerOf();
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  if (audience === "private") whisper(drawer, "On its way");
  else post(drawer, "On its way");
  await waitFor(() => expect(send).toHaveBeenCalled());
  await router.navigate("/chat");
  await router.navigate("/rooms/room-1?thread=a1");
  drawer = await drawerOf();
  const box = drawer.getByRole("textbox") as HTMLTextAreaElement;
  expect(box.readOnly).toBe(true);
  answer();
  await waitFor(() => expect(box.readOnly).toBe(false));
  // The feed still does not have the message.
  expect(drawer.getByRole("textbox")).toBe(box);
  expect(box.value).toBe("");
});

it("shows a kept draft of such a thread without being asked to reply again", async () => {
  const router = renderRoom("/rooms/room-1?thread=a1", room_with(message, status));
  let drawer = await drawerOf();
  fireEvent.click(drawer.getByRole("button", { name: "Reply and ask Writer" }));
  fireEvent.change(drawer.getByRole("textbox"), { target: { value: "Half written" } });
  await router.navigate("/chat");
  await router.navigate("/rooms/room-1?thread=a1");
  drawer = await drawerOf();
  expect((drawer.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Half written");
  expect(drawer.getByText("Replying asks Writer to answer.")).toBeTruthy();
});

it("quotes an agent's words as shown, without answering its message", async () => {
  const send = echo();
  renderRoom("/rooms/room-1", { ...room_with(status), "collab.send": send });
  fireEvent.click(await screen.findByRole("button", { name: "Quote" }));
  await waitFor(() => expect(body().value).toBe("> Sent the result privately to the requester.\n\n"));
  fireEvent.click(button("Send"));
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(send.mock.calls[0]?.[0]).not.toHaveProperty("reply_to_message_id");
});

it("keeps a reply to an agent's message in the thread it was written in", async () => {
  const answered = human("m3", "Good point", { reply_to_message_id: "a1", thread_root_id: "a1" });
  renderRoom("/rooms/room-1?thread=m1", room_with(message, status, answered));
  const drawer = await drawerOf();
  expect(drawer.getByText("Good point", { selector: "p" })).toBeTruthy();
});

it("gives focus back to the control that opened the thread", async () => {
  renderRoom("/rooms/room-1", room_with(message, human("m2", "Yes", { reply_to_message_id: "m1", thread_root_id: "m1" })));
  const open = await screen.findByRole("button", { name: "Open replies" });
  fireEvent.click(open);
  const drawer = await drawerOf();
  expect(document.activeElement).toBe(drawer.getByRole("textbox"));
  fireEvent.click(drawer.getByRole("button", { name: "Close replies" }));
  await waitFor(() => expect(document.activeElement).toBe(open));
});

describe.each(["web", "desktop"] as const)("the side panel on %s", (platform) => {
  const thread = () => room_with(message, human("m2", "Yes", { reply_to_message_id: "m1", thread_root_id: "m1" }));
  const panelKey = () => fireEvent.keyDown(window, { key: "|", code: "Backslash", ctrlKey: true, shiftKey: true });
  const panel = () => screen.queryByRole("complementary", { name: /^(Replies|Members)$/ });

  it("offers the thread and the members as views of one panel", async () => {
    const router = renderRoom("/rooms/room-1?thread=m1", thread(), platform);
    await screen.findByRole("tab", { name: "Replies", selected: true });
    fireEvent.click(screen.getByRole("tab", { name: "Members" }));
    expect(router.state.location.search).toBe("?thread=m1&panel=members");
    expect(await within(panel()!).findByText("Writer")).toBeTruthy();
    expect(document.querySelectorAll("aside.cv-inspector")).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "Replies" }));
    expect(router.state.location.search).toBe("?thread=m1");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(router.state.location.search).toBe("");
  });

  it("opens and closes from the keyboard, returning focus to where it was", async () => {
    renderRoom("/rooms/room-1", {}, platform);
    await screen.findByText("Ship today?");
    body().focus();
    panelKey();
    expect(panel()).toBeTruthy();
    // One view to show: a title, no tabs.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(button("Members").getAttribute("aria-expanded")).toBe("true");
    panelKey();
    expect(panel()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(body()));
  });

  it("takes focus into the members, on to a removal's confirmation and back", async () => {
    renderRoom("/rooms/room-1", {}, platform);
    await screen.findByText("Ship today?");
    fireEvent.click(button("Members"));
    const close = within(panel()!).getByRole("button", { name: "Close" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    fireEvent.click(within(panel()!).getAllByRole("button", { name: /^Remove / })[0]!);
    expect(document.activeElement).toBe(within(panel()!).getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(within(panel()!).getByRole("button", { name: "Close" }));
  });

  it("moves focus off the conversation list when it is hidden, and back in when shown", async () => {
    renderRoom("/rooms/room-1", {}, platform);
    await screen.findByText("Ship today?");
    const list = document.querySelector<HTMLElement>("aside.cv-side")!;
    list.querySelector<HTMLElement>("a[href]")!.focus();
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    expect(document.activeElement).toBe(button("Show conversation list"));
    fireEvent.click(button("Show conversation list"));
    expect(list.contains(document.activeElement)).toBe(true);
  });

  it("expands over the conversation, which takes no focus meanwhile, and comes back docked", async () => {
    renderRoom("/rooms/room-1", {}, platform);
    await screen.findByText("Ship today?");
    fireEvent.click(button("Members"));
    const main = document.querySelector("main.cv-main")!;
    expect(main.hasAttribute("inert")).toBe(false);
    fireEvent.click(button("Expand panel over the conversation"));
    expect(main.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(button("Put the panel back beside the conversation"));
    expect(main.hasAttribute("inert")).toBe(false);
    fireEvent.click(button("Expand panel over the conversation"));
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close" }));
    expect(main.hasAttribute("inert")).toBe(false);
    fireEvent.click(button("Members"));
    expect(button("Expand panel over the conversation")).toBeTruthy();
  });
});

it("covers the room at overlay widths and leaves the keyboard closed on a phone", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }));
  try {
    renderRoom("/rooms/room-1?thread=m1");
    const drawer = await drawerOf();
    expect(document.querySelector("main")!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(drawer.getByRole("button", { name: "Close replies" }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("pauses Reply and Quote while a send is unconfirmed, and says so", async () => {
  renderRoom("/rooms/room-1", {
    "collab.send": () => {
      throw new NoAnswerError();
    },
  });
  await screen.findByText("Ship today?");
  type("Once only");
  fireEvent.click(button("Send"));
  await screen.findByText(/Reply and Quote are paused/);
  expect((button("Reply") as HTMLButtonElement).disabled).toBe(true);
  expect((button("Quote") as HTMLButtonElement).disabled).toBe(true);
});

it("reads back to a thread's first message when opened by its address", async () => {
  const later = human("m2", "Yes", { reply_to_message_id: "m1", thread_root_id: "m1" });
  renderRoom("/rooms/room-1?thread=m1", {
    "collab.messages": (args: unknown) =>
      (args as { cursor?: string }).cursor ? page : { ...page, messages: [later], next_cursor: "older" },
  });
  const drawer = await drawerOf();
  await waitFor(() => expect(drawer.getByRole("textbox", { name: "Reply in this thread" })).toBeTruthy());
  expect(drawer.getByText("Ship today?", { selector: "p" })).toBeTruthy();
});

it("says so, with a way on, when a thread's first message is not there", async () => {
  renderRoom("/rooms/room-1?thread=gone");
  const drawer = await drawerOf();
  expect(drawer.getByText(/Can't find that message here/)).toBeTruthy();
  expect(drawer.getByRole("button", { name: "Check again" })).toBeTruthy();
});

/** A sync that says the room itself changed, once, so the reader reads it again. */
const changedOnce = (moved: () => boolean) => {
  let told = false;
  return () => {
    if (told || !moved()) return sync;
    told = true;
    return { ...sync, events: [{ event_id: "u1", type: "collab.room.updated" }] };
  };
};

describe.each(["web", "desktop"] as const)("room settings on %s", (platform) => {
  const settings = { ...room, version: 3, topic: "Old", visibility: "private" };
  const open = async (handlers: Record<string, FixtureHandler>, live = true) => {
    renderRoom("/rooms/room-1", { "collab.get": () => ({ ...metadata, room: settings }), ...handlers }, platform, {
      "room-settings": live ? "live" : "gated",
    });
    await screen.findByText("Ship today?");
    fireEvent.click(button("Members"));
    fireEvent.click(screen.getByText("Name, topic and visibility"));
  };

  it("sends only the changed fields with the version read", async () => {
    const update = vi.fn((_params: unknown) => ({ room: { ...settings, version: 4 } }));
    await open({ "collab.update": update });
    fireEvent.change(screen.getByLabelText("Topic"), { target: { value: "" } });
    fireEvent.click(button("Save changes"));
    await screen.findByText("Saved.");
    expect(update.mock.calls[0]?.[0]).toEqual({ room_id: "room-1", expected_version: 3, topic: "" });
  });

  it("says why a change was refused", async () => {
    for (const [code, text] of [
      ["version_conflict", /Someone else changed this room/],
      ["forbidden", /Only the room's owner or an admin/],
    ] as const) {
      await open({
        "collab.update": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "m", details: { relayCode: code } });
        },
      });
      fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Plan" } });
      fireEvent.click(button("Save changes"));
      expect(await screen.findByText(text)).toBeTruthy();
      cleanup();
    }
  });

  it("saves history defaults with the version the rename left behind", async () => {
    let now = settings;
    const defaults = vi.fn((_params: unknown) => ({ room: { ...now, version: 5 } }));
    await open({
      "collab.sync": changedOnce(() => now.version > 3),
      "collab.get": () => ({ ...metadata, room: now }),
      "collab.update": () => {
        now = { ...settings, name: "Plan", version: 4 };
        return { room: now };
      },
      "collab.defaults": defaults,
    });
    fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Plan" } });
    fireEvent.click(button("Save changes"));
    await screen.findAllByText("Plan");
    fireEvent.click(screen.getByText("History for future joins"));
    const picker = within(screen.getByRole("group", { name: "New members" }));
    fireEvent.click(picker.getByRole("radio", { name: "All messages" }));
    fireEvent.click(button("Apply"));
    await waitFor(() => expect(defaults).toHaveBeenCalled());
    expect(defaults.mock.calls[0]?.[0]).toMatchObject({ expected_version: 4, new_member_history: "all" });
  });

  it("keeps what was typed when the room changes underneath", async () => {
    let now = settings;
    await open({
      "collab.sync": changedOnce(() => now.version > 3),
      "collab.get": () => ({ ...metadata, room: now }),
      "collab.history": () => ({ ok: true }),
      "collab.update": () => {
        now = { ...settings, name: "Theirs", version: 4 };
        throw new RpcError({ code: "UNAVAILABLE", message: "m", details: { relayCode: "version_conflict" } });
      },
    });
    fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Mine" } });
    fireEvent.click(button("Save changes"));
    await screen.findAllByText("Theirs");
    expect((screen.getByLabelText("Group name") as HTMLInputElement).value).toBe("Mine");
    expect(screen.getAllByText(/Someone else changed this room/)).toHaveLength(1);
  });

  it("explains an older server and offers no fields", async () => {
    await open({}, false);
    expect(screen.getByText(/can't rename rooms/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});
