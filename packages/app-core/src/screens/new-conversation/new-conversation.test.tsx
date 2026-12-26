// @vitest-environment jsdom
import {
  ClientError,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { draftCount } from "../../features/conversation/drafts";
import { firstRun } from "../../features/conversation/followed-run";
import { ChatRoom } from "../../features/conversation/room";
import { RoomSidebar } from "../../features/conversation/room-sidebar";
import { startedState } from "../../features/conversation/started-conversation";
import { announceSignOut, verifiedKey } from "../../features/conversation/verified-key";
import { SessionScoped } from "../../features/start/session-observer";
import { type SignInAdapter, SignInAdapterProvider } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  stubMatchMedia,
  TEST_ACCOUNT,
} from "../../features/start/test-runtime.test-utils";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import NewConversationScreen from ".";
import { peekFirstMessage } from "./first-message";

const AGENTS = {
  agents: [
    { id: "super-agent", name: "Super Agent" },
    { id: "writer", name: "Writer" },
  ],
};
const NEW_KEY = "agent:writer:app:direct:me-1-abc";

/** Hands the query client to a test, to have the lists read again. */
function ClientProbe({ into }: { into: { client: QueryClient | null } }) {
  into.client = useQueryClient();
  return null;
}

/** The transport, telling the test when a screen starts listening to an event. */
function watched(transport: Transport, onSubscribe?: (event: string) => void): Transport {
  if (!onSubscribe) return transport;
  return {
    ...transport,
    subscribe(event, listener) {
      const off = transport.subscribe(event, listener);
      onSubscribe(event);
      return off;
    },
  };
}

function renderAt(
  path: string,
  element: ReactNode,
  handlers: Record<string, FixtureHandler>,
  demo = false,
  room: ReactNode = <p>conversation open</p>,
  onSubscribe?: (event: string) => void,
  capabilities: Parameters<typeof createCapabilities>[0] = { chat: "live" },
  adapter?: SignInAdapter,
) {
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  const router = createMemoryRouter(
    [
      { path: "/chat/new", element },
      { path: "/chat/:roomId?", element: room },
      { path: "/rooms/new", element: <p>sample room form</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo,
        transport: watched(createFixtureTransport(handlers), onSubscribe),
        capabilities: createCapabilities(capabilities),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <SignInAdapterProvider adapter={adapter ?? createFakeAdapter({}, { status: "signed-out" }).adapter}>
        <RouterProvider router={router} />
      </SignInAdapterProvider>
    </RuntimeProvider>,
  );
  return router;
}

const sidebar = (
  <RoomSidebar
    title="Conversations"
    entries={[]}
    status="success"
    onRetry={() => {}}
    agents={[]}
    agentsStatus="success"
    onRetryAgents={() => {}}
  />
);

describe("the conversations list's [+]", () => {
  afterEach(cleanup);

  it("starts a new conversation in a live build, never the rooms form a server may not offer", () => {
    renderAt("/chat/new", sidebar, {});
    expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/chat/new");
    expect(screen.queryByRole("link", { name: "New room" })).toBeNull();
  });

  it("keeps creating sample rooms in a demo build", () => {
    renderAt("/chat/new", sidebar, {}, true);
    expect(screen.getByRole("link", { name: "New room" }).getAttribute("href")).toBe("/rooms/new");
  });
});

describe("a new conversation", () => {
  afterEach(cleanup);

  it("sends the first message without a key and opens the conversation the server made", async () => {
    const sends: unknown[] = [];
    const router = renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": (p) => {
        sends.push(p);
        return { runId: "r1", sessionKey: NEW_KEY };
      },
    });
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "  Draft a launch post  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("conversation open");
    expect(sends).toEqual([{ agentId: "writer", message: "Draft a launch post", stream: true }]);
    expect(router.state.location.pathname).toBe(`/chat/${encodeURIComponent(NEW_KEY)}`);
  });

  it("sends with Enter, but not with the one that confirms a composition in WebKit", async () => {
    const send = vi.fn(() => ({ runId: "r1", sessionKey: NEW_KEY }));
    renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => AGENTS, "chat.send": send });
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "xin chào" } });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    await new Promise((r) => setTimeout(r, 50));
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    await screen.findByText("conversation open");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the message and says why when the server refuses it", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        throw new RpcError({ code: "PERMISSION_DENIED", message: "server words" });
      },
    });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The conversation didn't start: /);
    expect(alert.textContent).not.toContain("server words");
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Hi");
  });

  it("asks the person to check the list when the outcome is unknown", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        throw new ClientError("closed-early", { code: "UNAVAILABLE", message: "closed" });
      },
    });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't confirm");
    expect(screen.getByRole("link", { name: "Open Conversations" }).getAttribute("href")).toBe("/chat");
  });

  it("still asks to check the list when the next try was held back before it was sent", async () => {
    const held = new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "", retryable: true });
    const answers = [new ClientError("closed-early", { code: "UNAVAILABLE", message: "closed" }), held, held];
    const sends = vi.fn();
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        sends();
        throw answers.shift();
      },
    });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    for (const tries of [1, 2, 3]) {
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));
      await vi.waitFor(() => expect(sends).toHaveBeenCalledTimes(tries));
      expect((await screen.findByRole("alert")).textContent).toContain("couldn't confirm");
      expect(screen.getByRole("link", { name: "Open Conversations" })).toBeTruthy();
    }
  });

  it("says when no agent is available instead of an empty form", async () => {
    renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => ({ agents: [] }) });
    expect(await screen.findByText(/No agent is available/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("sends a demo build to its sample rooms", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {}, true);
    expect(await screen.findByText("sample room form")).toBeTruthy();
  });
});

describe("a first message not sent yet", () => {
  afterEach(() => {
    cleanup();
    // Another workspace drops the drafts these tests left.
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-other", name: "Other" }));
  });

  const field = async () => (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
  const write = async (value: string) => fireEvent.change(await field(), { target: { value } });

  it("counts as unsent work and is there again after leaving for another screen", async () => {
    const router = renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => AGENTS });
    await write("Draft a launch post");
    expect(draftCount()).toBe(1);
    await act(() => router.navigate("/chat"));
    expect(screen.getByText("conversation open")).toBeTruthy();
    expect(draftCount()).toBe(1);
    await act(() => router.navigate("/chat/new"));
    expect((await field()).value).toBe("Draft a launch post");
  });

  it("is dropped by Cancel", async () => {
    renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => AGENTS });
    await write("Never mind");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("conversation open");
    expect(draftCount()).toBe(0);
  });

  it("still counts while it is being sent, and no longer once the conversation started", async () => {
    let answer: (v: unknown) => void = () => {};
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => new Promise((resolve) => (answer = resolve)),
    });
    await write("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    expect(draftCount()).toBe(1);
    await act(async () => answer({ runId: "r1", sessionKey: NEW_KEY }));
    await screen.findByText("conversation open");
    expect(draftCount()).toBe(0);
  });

  it("cannot be sent again after leaving and coming back while it is being sent", async () => {
    let answer: (v: unknown) => void = () => {};
    let sends = 0;
    const router = renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        sends++;
        return new Promise((resolve) => (answer = resolve));
      },
    });
    await write("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    await act(() => router.navigate("/chat"));
    await act(() => router.navigate("/chat/new"));
    expect((await field()).value).toBe("Hi");
    expect((await field()).readOnly).toBe(true);
    expect((screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByRole("form"));
    await act(async () => answer({ runId: "r1", sessionKey: NEW_KEY }));
    await screen.findByText("conversation open");
    expect(sends).toBe(1);
    expect(router.state.location.pathname).toBe(`/chat/${encodeURIComponent(NEW_KEY)}`);
    expect(draftCount()).toBe(0);
  });

  it.each([NEW_KEY, undefined])("stays on the new draft when a cancelled send answers with key %s", async (sessionKey) => {
    let answer: (v: unknown) => void = () => {};
    const router = renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => new Promise((resolve) => (answer = resolve)),
    });
    await write("First");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("conversation open");
    await act(() => router.navigate("/chat/new"));
    await write("Second");
    await act(async () => answer({ runId: "r1", sessionKey }));
    expect(router.state.location.pathname).toBe("/chat/new");
    expect((await field()).value).toBe("Second");
    expect(draftCount()).toBe(1);
  });

  it("comes back with the agent it was written for, or the first one if that agent is gone", async () => {
    let agents = AGENTS.agents;
    const probe: { client: QueryClient | null } = { client: null };
    const form = (
      <>
        <ClientProbe into={probe} />
        <NewConversationScreen />
      </>
    );
    const router = renderAt("/chat/new", form, { "agents.list": () => ({ agents }) });
    const relist = (next: typeof agents) => {
      agents = next;
      return act(async () => probe.client?.invalidateQueries());
    };
    const agent = async () => ((await screen.findByRole("combobox", { name: "Agent" })) as HTMLSelectElement).value;
    const leaveAndReturn = async () => {
      await act(() => router.navigate("/chat"));
      await act(() => router.navigate("/chat/new"));
    };
    // The preset agent, never picked by hand: the message is still written for it.
    await write("For the super agent");
    await relist([{ id: "new-one", name: "New One" }, ...AGENTS.agents]);
    await screen.findByRole("option", { name: "New One" });
    expect(await agent()).toBe("super-agent");
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    await leaveAndReturn();
    expect(await agent()).toBe("writer");
    await relist(AGENTS.agents.slice(0, 1));
    await vi.waitFor(async () => expect(await agent()).toBe("super-agent"));
  });

  it.each([
    ["may have started", new ClientError("closed-early", { code: "UNAVAILABLE", message: "closed" }), "couldn't confirm"],
    ["was refused", new RpcError({ code: "PERMISSION_DENIED", message: "no" }), "didn't start"],
    [
      "was not sent",
      new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "", retryable: true }),
      "didn't start: Your message was not sent. Try again.",
    ],
  ])("still says it %s after the person left before the answer and came back", async (_name, error, words) => {
    let fail: (e: unknown) => void = () => {};
    const router = renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => new Promise((_resolve, reject) => (fail = reject)),
    });
    await write("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    await act(() => router.navigate("/chat"));
    await act(async () => fail(error));
    await act(() => router.navigate("/chat/new"));
    expect((await screen.findByRole("alert")).textContent).toContain(words);
    expect((await field()).value).toBe("Hi");
    // It goes with its message: an emptied form comes back clean.
    await write("");
    await act(() => router.navigate("/chat"));
    await act(() => router.navigate("/chat/new"));
    await field();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still counts when the send failed or its outcome is unknown", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        throw new ClientError("closed-early", { code: "UNAVAILABLE", message: "closed" });
      },
    });
    await write("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert");
    expect(draftCount()).toBe(1);
  });

  it("is never shown under another workspace", async () => {
    renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => AGENTS });
    await write("For Live only");
    act(() => useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-other", name: "Other" }));
    expect((await field()).value).toBe("");
  });
});

describe("a first message under a signed-in account", () => {
  const OTHER_WORKSPACE: SignedInAccount = { ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other Workspace" } };
  beforeAll(stubMatchMedia);
  afterEach(async () => {
    cleanup();
    await announceSignOut(TEST_ACCOUNT);
    useSession.getState().setSession(null, null);
  });

  function setup(signedIn = true, send: FixtureHandler = () => ({})) {
    const account = { status: "signed-in", account: TEST_ACCOUNT } as const;
    const fake = createFakeAdapter({}, signedIn ? account : { status: "signed-out" });
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    const { runtime } = createTestRuntime({ demo: false });
    runtime.transport = createFixtureTransport({ "agents.list": () => AGENTS, "chat.send": send });
    const { router } = renderScreen(
      runtime,
      <SessionScoped>
        <NewConversationScreen />
      </SessionScoped>,
      "/chat/new",
      { adapter: fake.adapter },
    );
    const signIn = (a: SignedInAccount) => act(() => fake.setSession({ status: "signed-in", account: a }));
    const end = () => act(() => fake.setSession({ status: "signed-out" }));
    return { router, signIn, end };
  }
  const field = async () => (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
  const agent = () => (screen.getByRole("combobox", { name: "Agent" }) as HTMLSelectElement).value;
  const writeForWriter = async (value: string) => {
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(await field(), { target: { value } });
  };

  it("is hidden in another workspace and comes back with its own", async () => {
    const { signIn } = setup();
    await writeForWriter("For this workspace");
    signIn(OTHER_WORKSPACE);
    await vi.waitFor(() => expect(useSession.getState().workspace?.id).toBe("ws-other"));
    expect((await field()).value).toBe("");
    expect(agent()).toBe("super-agent");
    signIn(TEST_ACCOUNT);
    await vi.waitFor(async () => expect((await field()).value).toBe("For this workspace"));
    expect(agent()).toBe("writer");
  });

  it("goes from the open form and the store when the account signs out on purpose", async () => {
    setup();
    await writeForWriter("Mine");
    expect(draftCount(TEST_ACCOUNT)).toBe(1);
    await act(() => announceSignOut(TEST_ACCOUNT));
    expect((await field()).value).toBe("");
    expect(agent()).toBe("super-agent");
    expect(draftCount()).toBe(0);
  });

  it.each([
    ["the text changes", () => fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Mine too" } })],
    ["an agent is picked", () => fireEvent.change(screen.getByRole("combobox", { name: "Agent" }), { target: { value: "super-agent" } })],
    ["it is sent", () => fireEvent.submit(screen.getByRole("form"))],
  ])("does not come back when %s in the same batch as the sign-out, and the next one is kept", async (_what, late) => {
    const send = vi.fn(() => ({}));
    const { router } = setup(true, send);
    await writeForWriter("Mine");
    const key = verifiedKey(TEST_ACCOUNT, "new-conversation");
    await act(async () => {
      void announceSignOut(TEST_ACCOUNT);
      late();
    });
    expect(send).not.toHaveBeenCalled();
    expect((await field()).value).toBe("");
    expect(peekFirstMessage(key, "")).toEqual({ agentId: "", problem: null, sending: null });
    expect(draftCount()).toBe(0);
    await writeForWriter("Next");
    await act(() => router.navigate("/login"));
    await act(() => router.navigate("/chat/new"));
    expect((await field()).value).toBe("Next");
    expect(agent()).toBe("writer");
  });

  it("is kept through an expired session for the same account", async () => {
    const { router, signIn, end } = setup();
    await writeForWriter("Before it expired");
    end();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(draftCount(TEST_ACCOUNT)).toBe(1);
    signIn(TEST_ACCOUNT);
    await act(() => router.navigate("/chat/new"));
    expect((await field()).value).toBe("Before it expired");
    expect(agent()).toBe("writer");
  });

  it("is no longer a draft when the identity is verified while it is being sent", async () => {
    let answer: (v: unknown) => void = () => {};
    const { router, signIn } = setup(false, () => new Promise((resolve) => (answer = resolve)));
    await writeForWriter("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    signIn(TEST_ACCOUNT);
    expect(draftCount(TEST_ACCOUNT)).toBe(1);
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    await act(async () => answer({ runId: "r1", sessionKey: NEW_KEY }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(`/chat/${encodeURIComponent(NEW_KEY)}`));
    expect(draftCount()).toBe(0);
  });

  it("does not open its conversation in another workspace opened meanwhile", async () => {
    let answer: (v: unknown) => void = () => {};
    const { router, signIn } = setup(true, () => new Promise((resolve) => (answer = resolve)));
    await writeForWriter("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("button", { name: "Sending…" });
    signIn(OTHER_WORKSPACE);
    await vi.waitFor(() => expect(useSession.getState().workspace?.id).toBe("ws-other"));
    const here = router.state.location.pathname;
    await act(async () => answer({ runId: "r1", sessionKey: NEW_KEY }));
    expect(router.state.location.pathname).toBe(here);
    expect(draftCount()).toBe(0);
  });
});

describe("landing in the conversation just started", () => {
  afterEach(cleanup);

  it("opens it before the list holds it and shows the whole first answer", async () => {
    const base = { runId: "r1", sessionKey: NEW_KEY, agentId: "writer" };
    let rest: (() => void) | null = null;
    let answered = false;
    let listening = false;
    renderAt(
      "/chat/new",
      <NewConversationScreen />,
      {
        "agents.list": () => AGENTS,
        // The server has not listed the conversation yet.
        "sessions.list": () => ({ sessions: [] }),
        "chat.history": () => {
          const asked = { id: "u1", role: "user", content: "Draft a launch post", createdAt: "2026-12-21T10:00:00Z" };
          // Once the run ended, history holds the stored reply too, as the server keeps it.
          const reply = { id: "a1", role: "assistant", content: "Here is the post.", createdAt: "2026-12-21T10:00:05Z" };
          return { messages: answered ? [asked, reply] : [asked] };
        },
        "chat.send": (_p, emit) => {
          // The run starts, and its first chunk streams, before the conversation is open.
          emit("agent", { ...base, type: "run.started" });
          emit("agent", { ...base, type: "chunk", payload: { content: "Here is " } });
          rest = () => {
            rest = null;
            emit("agent", { ...base, type: "chunk", payload: { content: "the post." } });
            answered = true;
            emit("agent", { ...base, type: "run.completed", payload: { content: "Here is the post." } });
          };
          return { runId: "r1", sessionKey: NEW_KEY };
        },
      },
      false,
      <ChatRoom forceCompact />,
      (event) => {
        if (event === "agent") listening = true;
      },
    );
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Draft a launch post" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // The first message shows from history in the conversation, not a "not found" notice.
    expect(await screen.findByText("Draft a launch post")).toBeTruthy();
    expect(screen.queryByText(/not found/i)).toBeNull();
    // The answer goes on streaming once the opened conversation listens to it.
    await vi.waitFor(() => expect(listening).toBe(true));
    act(() => rest?.());
    // The reply is whole, though its first chunk streamed before the conversation opened.
    expect(await screen.findByText("Here is the post.")).toBeTruthy();
  });

  it("shows the reply once, whole, when the history read at open answers after the run ended", async () => {
    const base = { runId: "r1", sessionKey: NEW_KEY, agentId: "writer" };
    const asked = { id: "u1", role: "user", content: "Draft a launch post", createdAt: "2026-12-21T10:00:00Z" };
    const reply = { id: "a1", role: "assistant", content: "Here is the post.", createdAt: "2026-12-21T10:00:05Z" };
    let emitRun: ((event: string, payload: unknown) => void) | null = null;
    let listening = false;
    // Each history read waits until the test answers it, with what the server held then.
    const reads: Array<(messages: unknown[]) => void> = [];
    renderAt(
      "/chat/new",
      <NewConversationScreen />,
      {
        "agents.list": () => AGENTS,
        "sessions.list": () => ({ sessions: [] }),
        "chat.history": () => new Promise((resolve) => reads.push((messages) => resolve({ messages }))),
        "chat.send": (_p, emit) => {
          emit("agent", { ...base, type: "run.started" });
          emitRun = emit;
          return { runId: "r1", sessionKey: NEW_KEY };
        },
      },
      false,
      <ChatRoom forceCompact />,
      (event) => {
        if (event === "agent") listening = true;
      },
    );
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Draft a launch post" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(listening && reads.length > 0).toBe(true));
    // The run ends while the history read made at open is still out.
    act(() => {
      emitRun?.("agent", { ...base, type: "chunk", payload: { content: "post." } });
      emitRun?.("agent", { ...base, type: "run.completed", payload: { content: "Here is the post." } });
    });
    // That read answers late, already holding the stored reply; any read after it does too.
    await act(async () => {
      while (reads.length) reads.shift()?.([asked, reply]);
    });
    await vi.waitFor(async () => {
      await act(async () => {
        while (reads.length) reads.shift()?.([asked, reply]);
      });
      expect(screen.getAllByText("Here is the post.")).toHaveLength(1);
    });
    expect(screen.getAllByText("Draft a launch post")).toHaveLength(1);
    expect(screen.queryByText("post.")).toBeNull();
  });

  it("still shows the reply when the late history read predates it", async () => {
    const base = { runId: "r1", sessionKey: NEW_KEY, agentId: "writer" };
    const asked = { id: "u1", role: "user", content: "Draft a launch post", createdAt: "2026-12-21T10:00:00Z" };
    const reply = { id: "a1", role: "assistant", content: "Here is the post.", createdAt: "2026-12-21T10:00:05Z" };
    let emitRun: ((event: string, payload: unknown) => void) | null = null;
    let listening = false;
    const reads: Array<(messages: unknown[]) => void> = [];
    renderAt(
      "/chat/new",
      <NewConversationScreen />,
      {
        "agents.list": () => AGENTS,
        "sessions.list": () => ({ sessions: [] }),
        "chat.history": () => new Promise((resolve) => reads.push((messages) => resolve({ messages }))),
        "chat.send": (_p, emit) => {
          emit("agent", { ...base, type: "run.started" });
          emitRun = emit;
          return { runId: "r1", sessionKey: NEW_KEY };
        },
      },
      false,
      <ChatRoom forceCompact />,
      (event) => {
        if (event === "agent") listening = true;
      },
    );
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Draft a launch post" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(listening && reads.length > 0).toBe(true));
    const atOpen = reads.shift();
    act(() => {
      emitRun?.("agent", { ...base, type: "run.completed", payload: { content: "Here is the post." } });
    });
    // The read made at open answers last, from before the reply was stored.
    await act(async () => {
      atOpen?.([asked]);
    });
    await vi.waitFor(async () => {
      await act(async () => {
        while (reads.length) reads.shift()?.([asked, reply]);
      });
      expect(screen.getAllByText("Here is the post.")).toHaveLength(1);
    });
  });

  it("returns to the list when the server named no conversation, and shows none of that turn", async () => {
    let emitRun: ((event: string, payload: unknown) => void) | null = null;
    let listening = false;
    const router = renderAt(
      "/chat/new",
      <NewConversationScreen />,
      {
        "agents.list": () => AGENTS,
        "sessions.list": () => ({ sessions: [{ key: "agent:writer:app:direct:me-1-old", agentId: "writer", label: "Earlier" }] }),
        "chat.history": () => ({ messages: [] }),
        // The first frame named no key: the turn's events belong to no conversation.
        "chat.send": (_p, emit) => {
          emitRun = emit;
          return { runId: "r1" };
        },
      },
      false,
      <ChatRoom />,
      (event) => {
        if (event === "agent") listening = true;
      },
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // Back to the list (which then opens the first conversation on a wide window).
    await vi.waitFor(() => expect(router.state.location.pathname).not.toBe("/chat/new"));
    expect(router.state.location.pathname.startsWith("/chat")).toBe(true);
    await vi.waitFor(() => expect(listening).toBe(true));
    act(() => {
      const base = { runId: "r1", sessionKey: "", agentId: "writer" };
      emitRun?.("agent", { ...base, type: "chunk", payload: { content: "Orphan answer" } });
      emitRun?.("agent", { ...base, type: "run.completed", payload: { content: "Orphan answer" } });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Orphan answer")).toBeNull();
  });
});

describe("a first message whose run fails", () => {
  beforeAll(stubMatchMedia);
  afterEach(async () => {
    cleanup();
    await announceSignOut(TEST_ACCOUNT);
    useSession.getState().setSession(null, null);
    sessionStorage.clear();
  });

  const WORDS = "Draft a launch post";
  const ASKED = { id: "u1", role: "user", content: WORDS, createdAt: "2026-12-21T10:00:00Z" };
  const AGAIN = { name: "Ask again" };
  const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
  const STATUS: Record<string, FixtureHandler> = {
    pending: () => new Promise(() => {}),
    refused: () => {
      throw new RpcError({ code: "METHOD_NOT_FOUND", message: "x" });
    },
    idle: () => ({ running: false, run_id: null }),
    running: () => ({ running: true, run_id: "first" }),
    "running, unnamed": () => ({ running: true, run_id: null }),
    failed: () => ended("failed"),
    cancelled: () => ended("cancelled"),
    completed: () => ended("completed"),
    "failed, another run": () => ended("failed", "other"),
  };
  const ended = (outcome: string, run_id = "first") => ({ running: false, run_id: null, last_run: { run_id, outcome } });
  /** What the conversation's page can meet while its run is still going or no longer known. */
  const LIVE = ["pending", "refused", "idle", "running"];
  const BEFORE: Record<string, object | null> = {
    nothing: null,
    "a chunk": { type: "chunk", payload: { content: "Here is " } },
    "its start": { type: "run.started" },
    "a tool call": { type: "tool.call", payload: { id: "t1", name: "search" } },
  };

  /** Starts a conversation through the form and waits until it is open. */
  async function start({
    silent = false,
    status = "idle" as string | FixtureHandler,
    messages = [ASKED] as object[],
    history = (() => ({ messages })) as FixtureHandler,
    verified = true,
    early = null as object | null,
  } = {}) {
    const sends: unknown[] = [];
    const answer = typeof status === "string" ? (STATUS[status] as FixtureHandler) : status;
    let out: (event: string, payload: unknown) => void = () => {};
    let listening = false;
    const emit = (event: object) => out("agent", { sessionKey: NEW_KEY, agentId: "writer", runId: "first", ...event });
    const adapter = createFakeAdapter({}, verified ? { status: "signed-in", account: TEST_ACCOUNT } : { status: "signed-out" }).adapter;
    const router = renderAt(
      "/chat/new",
      <NewConversationScreen />,
      {
        "agents.list": () => AGENTS,
        "sessions.list": () => ({ sessions: [] }),
        "chat.history": history,
        "chat.session.status": answer,
        "chat.send": (p, send) => {
          sends.push(p);
          out = send;
          if (sends.length > 1 && silent) return new Promise(() => {});
          if (sends.length > 1) return { runId: `later-${sends.length}`, sessionKey: NEW_KEY };
          if (early) emit(early);
          return { runId: "first", sessionKey: NEW_KEY };
        },
      },
      false,
      <ChatRoom forceCompact />,
      (event) => {
        if (event === "agent") listening = true;
      },
      { chat: "live", "run-status": "live" },
      adapter,
    );
    act(() => useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace));
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: WORDS } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(listening).toBe(true));
    await flush();
    return { sends, router, emit: (event: object) => act(() => emit(event)) };
  }
  const FAILED = { type: "run.failed", payload: { message: "x" } };
  const failure = () => screen.queryByRole("alert");
  const reopen = async (router: Awaited<ReturnType<typeof start>>["router"]) => {
    await act(() => router.navigate("/rooms/new"));
    await act(() =>
      router.navigate(`/chat/${encodeURIComponent(NEW_KEY)}`, { state: startedState({ agentId: "writer", sessionKey: NEW_KEY }) }),
    );
    await flush();
  };

  it.each(
    LIVE.flatMap((status) => Object.keys(BEFORE).flatMap((before) => [true, false].map((verified) => ({ status, before, verified })))),
  )("offers it again with the status $status after $before (verified: $verified)", async ({ status, before, verified }) => {
    const { sends, emit } = await start({ status, verified });
    const event = BEFORE[before];
    if (event) emit(event);
    await flush();
    emit(FAILED);
    await flush();
    fireEvent.click(await screen.findByRole("button", AGAIN));
    await flush();
    expect(sends.slice(1)).toEqual([{ agentId: "writer", sessionKey: NEW_KEY, message: WORDS, stream: true }]);
  });

  it("offers it again after leaving and coming back meanwhile", async () => {
    const { sends, emit, router } = await start({ status: "running" });
    await reopen(router);
    emit(FAILED);
    fireEvent.click(await screen.findByRole("button", AGAIN));
    await flush();
    expect(sends.slice(1)).toMatchObject([{ message: WORDS }]);
  });

  it.each([
    ["the server did not store the message", [], "first"],
    ["another question came after it", [ASKED, { ...ASKED, id: "u2", content: "from my phone" }], "first"],
    ["another run failed", [ASKED], "other"],
  ])("offers nothing when %s", async (_why, messages, runId) => {
    const { emit } = await start({ messages });
    emit({ ...FAILED, runId });
    await flush();
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", AGAIN)).toBeNull();
  });

  it.each([
    ["answered", false],
    ["not answered yet", true],
  ])("is not taken for the question of a message sent after it, %s", async (_how, silent) => {
    const { sends, emit } = await start({ silent });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "and a second one" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush();
    expect(sends).toHaveLength(2);
    emit(FAILED);
    await flush();
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", AGAIN)).toBeNull();
  });

  it("leaves no run to follow when it had already ended", async () => {
    await start({ early: { type: "run.completed", payload: { content: "Here is the post." } } });
    expect(sessionStorage).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  describe("before its page opened", () => {
    it.each([
      ["and its event was missed", null, true],
      ["and its event came first", FAILED, true],
      ["without a verified identity", null, false],
    ])("shows the failure and offers it again, %s", async (_how, early, verified) => {
      const { sends } = await start({ status: "failed", early, verified });
      expect(failure()).not.toBeNull();
      expect(sessionStorage).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", AGAIN));
      await flush();
      expect(sends.slice(1)).toMatchObject([{ message: WORDS }]);
    });

    it("shows that it was stopped", async () => {
      await start({ status: "cancelled" });
      expect(screen.getByText(/won't continue this answer/)).toBeTruthy();
    });

    it("shows the failure without offering a message the server did not store", async () => {
      await start({ status: "failed", messages: [] });
      expect(failure()).not.toBeNull();
      expect(screen.queryByRole("button", AGAIN)).toBeNull();
    });

    it.each([
      ["it was answered", "completed", [ASKED]],
      ["another run failed", "failed, another run", [ASKED]],
      ["history holds its reply", "failed", [ASKED, { id: "a1", role: "assistant", content: "Here is the post." }]],
      ["another question came after it", "failed", [ASKED, { ...ASKED, id: "u2", content: "from my phone" }]],
    ])("shows no failure when %s", async (_why, status, messages) => {
      await start({ status, messages });
      expect(failure()).toBeNull();
      expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    });

    it.each([true, false])("shows the failure on coming back when it was left before history arrived (verified: %s)", async (verified) => {
      let slow = true;
      const waiting: (() => void)[] = [];
      const page = { messages: [ASKED] };
      const { router, sends } = await start({
        status: "failed",
        verified,
        history: () => (slow ? new Promise((resolve) => waiting.push(() => resolve(page))) : page),
      });
      expect(failure()).toBeNull();
      await act(() => router.navigate("/rooms/new"));
      slow = false;
      await act(async () => {
        for (const release of waiting) release();
      });
      await flush();
      await reopen(router);
      expect(failure()).not.toBeNull();
      fireEvent.click(screen.getByRole("button", AGAIN));
      await flush();
      expect(sends.slice(1)).toMatchObject([{ message: WORDS }]);
    });

    it("shows the failure once: not again when the conversation is opened later", async () => {
      const { router } = await start({ status: "failed" });
      expect(failure()).not.toBeNull();
      await reopen(router);
      expect(screen.getByText(WORDS)).toBeTruthy();
      expect(failure()).toBeNull();
    });
  });

  it.each(["pending", "idle"])("does not bring back a failure seen here and put away, with the status %s before", async (status) => {
    let now = STATUS[status] as FixtureHandler;
    const { emit, router } = await start({ status: (p, send) => now(p, send) });
    emit(FAILED);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    now = STATUS.failed as FixtureHandler;
    await reopen(router);
    expect(screen.getByText(WORDS)).toBeTruthy();
    expect(failure()).toBeNull();
  });

  it.each([true, false])("shows on coming back that a run seen in flight failed meanwhile, once (verified: %s)", async (verified) => {
    let now = STATUS.running as FixtureHandler;
    const { router } = await start({ status: (p, send) => now(p, send), verified });
    await act(() => router.navigate("/rooms/new"));
    now = STATUS.failed as FixtureHandler;
    await reopen(router);
    expect(failure()).not.toBeNull();
    expect(screen.getByRole("button", AGAIN)).toBeTruthy();
    await reopen(router);
    expect(screen.getByText(WORDS)).toBeTruthy();
    expect(failure()).toBeNull();
  });

  it.each([true, false])("does not bring back a failure put away after the run was seen in flight (verified: %s)", async (verified) => {
    let now = STATUS.running as FixtureHandler;
    const { emit, router } = await start({ status: (p, send) => now(p, send), verified });
    // An older server's events name no run.
    emit({ ...FAILED, runId: undefined });
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    now = STATUS.failed as FixtureHandler;
    await reopen(router);
    expect(screen.getByText(WORDS)).toBeTruthy();
    expect(failure()).toBeNull();
  });

  describe("whose stream was cut", () => {
    const CUT = { type: "run.failed", payload: { message: "x", interrupted: true } };
    const cases = (whys: string[]) => whys.flatMap((why) => [true, false].map((verified) => ({ why, verified })));

    /** Cuts the stream while the server answers `status`, and returns a way to change that answer. */
    async function cutOff(status: string, verified: boolean, before = "running") {
      let now = STATUS[before] as FixtureHandler;
      const started = await start({ status: (p, send) => now(p, send), verified });
      const answer = (next: string) => {
        now = STATUS[next] as FixtureHandler;
      };
      answer(status);
      started.emit(CUT);
      await flush();
      return { ...started, answer };
    }

    it.each(cases(["running", "pending"]))(
      "shows on coming back that it failed meanwhile, once, when left with the status $why (verified: $verified)",
      async ({ why, verified }) => {
        const { router, answer } = await cutOff(why, verified);
        if (why === "running") expect(failure()).toBeNull();
        await act(() => router.navigate("/rooms/new"));
        answer("failed");
        await reopen(router);
        expect(failure()).not.toBeNull();
        expect(screen.getByRole("button", AGAIN)).toBeTruthy();
        await reopen(router);
        expect(screen.getByText(WORDS)).toBeTruthy();
        expect(failure()).toBeNull();
      },
    );

    it.each(cases(["pending", "idle"]))(
      "does not bring back the failure once put away with the status $why (verified: $verified)",
      async ({ why, verified }) => {
        const { router, answer } = await cutOff(why, verified);
        fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
        answer("failed");
        for (const _visit of [1, 2]) {
          await reopen(router);
          expect(screen.getByText(WORDS)).toBeTruthy();
          expect(failure()).toBeNull();
        }
      },
    );

    it.each(cases(["put away", "shown once the server said it was over"]))(
      "does not bring back the failure $why when only the cut named the run (verified: $verified)",
      async ({ why, verified }) => {
        const { router, answer } = await cutOff(why === "put away" ? "pending" : "idle", verified, "running, unnamed");
        expect(failure()).not.toBeNull();
        if (why === "put away") fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        answer("failed");
        await reopen(router);
        expect(screen.getByText(WORDS)).toBeTruthy();
        expect(failure()).toBeNull();
      },
    );

    it.each([true, false])("does not bring back a failure put away after it went on (verified: %s)", async (verified) => {
      const { emit, router, answer } = await cutOff("running", verified);
      emit(FAILED);
      await flush();
      fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
      answer("failed");
      await reopen(router);
      expect(screen.getByText(WORDS)).toBeTruthy();
      expect(failure()).toBeNull();
    });

    it.each([true, false])("does not repeat a failure seen here after it went on (verified: %s)", async (verified) => {
      const { emit, router, answer } = await cutOff("running", verified);
      emit(FAILED);
      await flush();
      expect(failure()).not.toBeNull();
      answer("failed");
      await reopen(router);
      expect(screen.getByText(WORDS)).toBeTruthy();
      expect(failure()).toBeNull();
    });

    it.each([true, false])("does not repeat the failure shown once the server said it was over (verified: %s)", async (verified) => {
      const { router, answer } = await cutOff("idle", verified);
      expect(failure()).not.toBeNull();
      answer("failed");
      await reopen(router);
      expect(screen.getByText(WORDS)).toBeTruthy();
      expect(failure()).toBeNull();
    });
  });

  it.each([true, false])("is forgotten when an account signs out on purpose (verified: %s)", async (verified) => {
    await start({ verified });
    expect(firstRun("first")).toBeDefined();
    await act(() => announceSignOut(TEST_ACCOUNT));
    expect(firstRun("first")).toBeUndefined();
  });
});

describe("opened to write to one agent", () => {
  afterEach(cleanup);

  it("waits for an agent the earlier list lacks, never picking another in its place", async () => {
    let list = AGENTS.agents.slice(0, 1);
    let answer = () => {};
    let reads = 0;
    const into: { client: QueryClient | null } = { client: null };
    const router = renderAt(
      "/chat/new",
      <>
        <ClientProbe into={into} />
        <NewConversationScreen />
      </>,
      {
        "agents.list": () => {
          reads += 1;
          if (reads === 1) return { agents: list };
          return new Promise((resolve) => {
            answer = () => resolve({ agents: list });
          });
        },
      },
    );
    const agent = await screen.findByLabelText<HTMLSelectElement>("Agent");
    expect(agent.value).toBe("super-agent");
    list = AGENTS.agents;
    await act(() => router.navigate("/chat/new", { state: { conversationWith: "writer" } }));
    expect(agent.value).toBe("");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hello" } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    await act(async () => answer());
    expect(agent.value).toBe("writer");
    expect(reads).toBe(2);
  });

  it.each(["gone", "unreadable"])("leaves the choice to the person when the list read again is %s", async (kind) => {
    let reads = 0;
    const sent: unknown[] = [];
    const into: { client: QueryClient | null } = { client: null };
    const router = renderAt(
      "/chat/new",
      <>
        <ClientProbe into={into} />
        <NewConversationScreen />
      </>,
      {
        "agents.list": () => {
          reads += 1;
          if (reads > 1 && kind === "unreadable") throw new Error("unreadable");
          return { agents: AGENTS.agents };
        },
        "chat.send": (p) => {
          sent.push(p);
          return { sessionKey: "agent:writer:app:direct:me-1-new" };
        },
      },
    );
    const agent = await screen.findByLabelText<HTMLSelectElement>("Agent");
    await act(() => router.navigate("/chat/new", { state: { conversationWith: "departed" } }));
    await screen.findByText(/Choose who gets this message/, {}, { timeout: 8000 });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hello" } });
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(agent.value).toBe("");
    expect(send.disabled).toBe(true);
    fireEvent.change(agent, { target: { value: "writer" } });
    expect(screen.queryByText(/Choose who gets this message/)).toBeNull();
    await act(async () => send.click());
    expect(sent).toEqual([{ agentId: "writer", message: "hello", stream: true }]);
  });
});
