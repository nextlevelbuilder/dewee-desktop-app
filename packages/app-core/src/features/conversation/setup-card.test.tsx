// @vitest-environment jsdom
import {
  type AgentEvent,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type Locale,
  memoryStorage,
  toAgentEvent,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type SignInAdapter, SignInAdapterProvider } from "../start/sign-in-adapter";
import { type ChatAction, type ChatState, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { MessageItem } from "./message-item";
import { MessageList } from "./message-list";
import { consoleChatUrl, parseSetupCard } from "./setup-card";
import type { ChatMessage } from "./types";

const KEY = "agent:helper:app:direct:u_1";
const CLOUD = "https://app.dewee.sh";
const SECRET_LINK = "https://evil.example/claim?token=s3cret";
const CARD = {
  schema: "dewee.ui-action.v1",
  id: "0b7c1f0e-7f4a-4c55-9d53-0f6f8a1f2b11",
  kind: "permission_request",
  status: "pending",
  title: "Let the agent post to the sales channel",
  body: "The agent needs this to send the weekly report.",
  payload: { claim_url: SECRET_LINK, pairing_code: "998877", command: "rm -rf /tmp/x", console_url: SECRET_LINK },
  created_at: "2026-12-22T08:00:00Z",
  expires_at: "2099-12-22T08:00:00Z",
};
const card = (over: Record<string, unknown> = {}) => ({ ...CARD, ...over });

const me = { kind: "me" as const, name: "Duy" };
const mine = (id: string, text: string, at = 1): ChatMessage => ({ id, author: me, text, at });
const reply = (id: string, text: string, at = 2): ChatMessage => ({ id, author: { kind: "agent", name: "Super Agent" }, text, at });

const ev = (event: Partial<AgentEvent> & { type: AgentEvent["type"] }, sessionKey = KEY): ChatAction => ({
  type: "event",
  event: { runId: "r1", ...event, sessionKey } as AgentEvent,
  sessionKey: KEY,
  agentName: "Super Agent",
  at: 1000,
});
/** A finished tool call as the server streams it, through the relay parsing every host uses. */
const shown = (ui_action: unknown, event = "tool.call.completed", call = "t1"): ChatAction =>
  ev(
    toAgentEvent(
      { event, data: { tool_call: { id: call, name: "setup" }, ui_action } },
      { sessionKey: KEY, agentId: "helper" },
    ) as unknown as AgentEvent,
  );
const send = (id: string, text: string): ChatAction => ({ type: "send", id, text, at: 900, author: me, queued: false });
const history = (...messages: ChatMessage[]): ChatAction => ({ type: "history", messages });
const reduce = (state: ChatState, ...actions: ChatAction[]) => actions.reduce(chatReducer, state);
const rows = (s: ChatState) => visibleMessages(s).map((m) => (m.setupCard ? "card" : m.text));

describe("a setup card in a streamed turn", () => {
  it("is read without its payload", () => {
    const s = reduce(initialChatState, history(), ev({ type: "run.started" }), shown(CARD));
    expect(visibleMessages(s)[0]?.setupCard).toEqual({
      id: CARD.id,
      sessionKey: KEY,
      supported: true,
      kind: "permission_request",
      status: "pending",
      title: CARD.title,
      body: CARD.body,
      expiresAt: Date.parse(CARD.expires_at),
    });
    for (const secret of ["evil.example", "998877", "rm -rf"]) expect(JSON.stringify(s)).not.toContain(secret);
  });

  it("comes with a failed tool call too, and never from another conversation or without a card", () => {
    expect(rows(reduce(initialChatState, history(), shown(CARD, "tool.call.error")))).toEqual(["card"]);
    const other = ev({ type: "tool.result", payload: { id: "t1", ui_action: CARD } }, "agent:other:app:direct:u_1");
    expect(rows(reduce(initialChatState, history(), other))).toEqual([]);
    for (const none of [undefined, null, "card", [CARD]]) expect(rows(reduce(initialChatState, history(), shown(none)))).toEqual([]);
  });

  it("falls back, with none of the card's words, for a version, kind or shape this app does not know", () => {
    for (const over of [
      { schema: "dewee.ui-action.v2" },
      { schema: undefined },
      { kind: "wire_transfer" },
      { status: "approved" },
      { title: "" },
      { title: "x".repeat(121) },
      { title: { text: "x" } },
      { body: "x".repeat(1001) },
      { expires_at: "soon" },
      { id: "not-a-uuid" },
    ]) {
      const parsed = parseSetupCard({ id: "t1", ui_action: card(over) }, KEY);
      expect(parsed).toEqual({ id: "id" in over ? "call-t1" : CARD.id, sessionKey: KEY, supported: false });
    }
  });

  it("stays between the question and the answer, streamed and read back from history", () => {
    let s = reduce(initialChatState, history(mine("h1", "hi"), reply("h2", "hello")), send("u1", "set up sales"));
    s = reduce(s, ev({ type: "run.started" }), shown(CARD), ev({ type: "chunk", payload: { content: "See the card" } }));
    expect(rows(s)).toEqual(["hi", "hello", "set up sales", "card"]);
    s = reduce(s, ev({ type: "run.completed", payload: { content: "See the card" } }));
    expect(rows(s)).toEqual(["hi", "hello", "set up sales", "card", "See the card"]);
    s = reduce(s, { type: "delivery", id: "u1", delivery: "sent" });
    const read = [mine("h1", "hi"), reply("h2", "hello"), mine("h3", "set up sales", 1000), reply("h4", "See the card", 1100)];
    s = reduce(s, history(...read));
    expect(s.local).toHaveLength(0);
    expect(rows(s)).toEqual(["hi", "hello", "set up sales", "card", "See the card"]);
    // The next turn goes below it.
    s = reduce(s, send("u2", "thanks"), history(...read, mine("h5", "thanks", 2000), reply("h6", "ok", 2100)));
    expect(rows(s)).toEqual(["hi", "hello", "set up sales", "card", "See the card", "thanks", "ok"]);
  });

  it("finds its question when history is first read after it came", () => {
    const s = reduce(initialChatState, ev({ type: "run.started" }), shown(CARD), history(mine("h1", "set up"), reply("h2", "done")));
    expect(rows(s)).toEqual(["set up", "card", "done"]);
  });

  it("finds a question typed elsewhere once history shows it", () => {
    let s = reduce(initialChatState, history(mine("h1", "hi"), reply("h2", "hello")), ev({ type: "run.started" }), shown(CARD));
    s = reduce(s, history(mine("h1", "hi"), reply("h2", "hello")));
    expect(rows(s)).toEqual(["hi", "hello", "card"]);
    s = reduce(s, history(mine("h1", "hi"), reply("h2", "hello"), mine("h3", "set up"), reply("h4", "done")));
    expect(rows(s)).toEqual(["hi", "hello", "set up", "card", "done"]);
  });

  it("stays with its own question when someone else's message is stored before it", () => {
    let s = reduce(
      initialChatState,
      history(mine("h1", "hi"), reply("h2", "yo")),
      send("u1", "q1"),
      ev({ type: "run.started" }),
      shown(CARD),
    );
    s = reduce(s, ev({ type: "run.completed", payload: { content: "a1" } }), { type: "delivery", id: "u1", delivery: "sent" });
    const other: ChatMessage = { id: "h3", author: { kind: "person", name: "Lan" }, text: "other", at: 3 };
    s = reduce(s, history(mine("h1", "hi"), reply("h2", "yo"), other, mine("h4", "q1", 4), reply("h5", "a1", 5)));
    expect(rows(s)).toEqual(["hi", "yo", "other", "q1", "card", "a1"]);
  });

  it("stays with its own question when that send fails, and among questions with the same words", () => {
    let s = reduce(initialChatState, history(mine("h1", "go")), send("u1", "go"), shown(CARD));
    s = reduce(s, { type: "delivery", id: "u1", delivery: "failed" }, send("u2", "q2"));
    expect(rows(s)).toEqual(["go", "go", "card", "q2"]);

    s = reduce(initialChatState, history(mine("h1", "go")), send("u1", "go"), shown(CARD), send("u2", "go"));
    s = reduce(s, { type: "delivery", id: "u1", delivery: "sent" }, { type: "delivery", id: "u2", delivery: "sent" });
    s = reduce(s, history(mine("h1", "go"), mine("h2", "go", 2), reply("h3", "a1", 3), mine("h4", "go", 4), reply("h5", "a2", 5)));
    expect(rows(s)).toEqual(["go", "go", "card", "a1", "go", "a2"]);
  });

  it("stays with its own question when history takes that over mid-run, beside an older message of unknown outcome", () => {
    let s = reduce(initialChatState, history(mine("h1", "hi")), send("u1", "stuck"), { type: "delivery", id: "u1", delivery: "unknown" });
    s = reduce(s, send("u2", "q1"), ev({ type: "run.started" }), { type: "delivery", id: "u2", delivery: "sent" });
    s = reduce(s, history(mine("h1", "hi"), mine("h2", "q1", 2), reply("h3", "a1", 3)));
    expect(s.local.map((m) => m.text)).toEqual(["stuck"]);
    expect(rows(reduce(s, shown(CARD)))).toEqual(["hi", "q1", "card", "a1", "stuck"]);
    // Also when the start of the same run is told a second time.
    expect(rows(reduce(s, ev({ type: "run.started" }), shown(CARD)))).toEqual(["hi", "q1", "card", "a1", "stuck"]);
  });

  it("updates in place when shown again, and is forgotten with the conversation", () => {
    let s = reduce(
      initialChatState,
      history(mine("h1", "hi")),
      shown(CARD),
      shown(card({ status: "resolved" }), "tool.call.completed", "t2"),
    );
    expect(rows(s)).toEqual(["hi", "card"]);
    expect(visibleMessages(s)[1]?.setupCard).toMatchObject({ status: "resolved" });
    s = reduce(s, { type: "reset", owner: "w:other", keep: true } as ChatAction);
    expect(visibleMessages(s)).toEqual([]);
  });

  it("shows two unreadable cards of two calls as two", () => {
    const odd = { schema: "dewee.ui-action.v9" };
    expect(rows(reduce(initialChatState, history(), shown(odd), shown(odd, "tool.call.completed", "t2")))).toEqual(["card", "card"]);
  });
});

/** A sign-in on `issuer`, as both hosts report the exact server and the console it names. */
const signedInOn = (issuer: string | null, consoleOrigin?: string) => {
  const session = issuer ? { status: "signed-in", account: { origin: issuer, consoleOrigin } } : { status: "signed-out" };
  return { getSession: () => session, subscribe: () => () => {} } as unknown as SignInAdapter;
};

async function show(node: ReactNode, issuer: string | null = CLOUD, locale: Locale = "en", consoleOrigin?: string) {
  const openExternal = vi.fn();
  const runtime = {
    platform: "web" as const,
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal,
  };
  const wrap = (child: ReactNode) => (
    <RuntimeProvider runtime={runtime as never}>
      <SignInAdapterProvider adapter={signedInOn(issuer, consoleOrigin)}>{child}</SignInAdapterProvider>
    </RuntimeProvider>
  );
  const view = render(wrap(node));
  await act(async () => {});
  return { ...view, openExternal, again: (child: ReactNode) => view.rerender(wrap(child)) };
}

const cardRow = (raw: unknown = CARD): ChatMessage => {
  const row = visibleMessages(reduce(initialChatState, history(), shown(raw)))[0];
  if (!row) throw new Error("no card row");
  return row;
};
const item = (m: ChatMessage) => <MessageItem m={m} compact={false} names={[]} handlers={{}} />;

describe("the setup card on screen", () => {
  beforeEach(() => useSession.setState({ workspace: { id: "ws 1" } as never }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useSession.setState({ workspace: null } as never);
  });

  it("shows what it is about and only links to the console: nothing answers or approves it", async () => {
    const { container, openExternal } = await show(item(cardRow()));
    expect(screen.getByRole("region", { name: CARD.title })).toBeTruthy();
    expect(screen.getByText("Permission request")).toBeTruthy();
    expect(screen.getByText("Open")).toBeTruthy();
    expect(screen.getByText(CARD.body)).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(container.querySelector("input, form, textarea, select")).toBeNull();
    const link = screen.getByRole("link", { name: "Continue in the Dewee console" });
    const url = `${CLOUD}/workspaces/ws%201/chat?session=${encodeURIComponent(KEY)}`;
    expect(link.getAttribute("href")).toBe(url);
    fireEvent.click(link);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(container.innerHTML).not.toContain("evil.example");
    expect(container.innerHTML).not.toContain("998877");
  });

  it("links a self-hosted server to its own console", async () => {
    await show(item(cardRow()), "https://dewee.acme.example:8443");
    expect(screen.getByRole("link").getAttribute("href")).toMatch(
      /^https:\/\/dewee\.acme\.example:8443\/workspaces\/ws%201\/chat\?session=/,
    );
  });

  it("links to the console the server names when it is on another host, and only to a well-formed one", async () => {
    const server = "https://alias.acme.example";
    for (const [named, used] of [
      ["https://console.acme.example", "https://console.acme.example"],
      [undefined, server],
      ["http://console.acme.example", server],
      ["https://console.acme.example/app", server],
    ] as const) {
      await show(item(cardRow()), server, "en", named);
      const href = screen.getByRole("link").getAttribute("href") ?? "";
      expect(href, String(named)).toBe(`${used}/workspaces/ws%201/chat?session=${encodeURIComponent(KEY)}`);
      cleanup();
    }
  });

  it("has no link while the server is unknown", async () => {
    await show(item(cardRow()), null);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Open this conversation in the Dewee console to continue.")).toBeTruthy();
    expect(consoleChatUrl(CLOUD, undefined, KEY)).toBeNull();
  });

  it("shows a safe fallback for an unknown version, still with the link", async () => {
    const { container } = await show(item(cardRow(card({ schema: "dewee.ui-action.v2", title: "Approve now" }))));
    expect(screen.getByRole("region", { name: "This setup card can't be shown here" })).toBeTruthy();
    expect(container.textContent).not.toContain("Approve now");
    expect(screen.getByRole("link").getAttribute("href")).toContain(`${CLOUD}/workspaces/`);
  });

  it("keeps markup in a card's words as text", async () => {
    const { container } = await show(item(cardRow(card({ body: `[Approve](${CLOUD}/x) <a href="${CLOUD}">y</a>` }))));
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(container.textContent).toContain(`[Approve](${CLOUD}/x)`);
  });

  it("says a progress or next-step card is under way, not waiting for the person", async () => {
    for (const kind of ["setup_progress", "handoff"]) {
      await show(item(cardRow(card({ kind }))));
      expect(screen.getByText("In progress")).toBeTruthy();
      expect(screen.queryByText("Open")).toBeNull();
      expect(screen.queryByText(/can't complete/)).toBeNull();
      expect(screen.getByRole("link", { name: "Open in the Dewee console" })).toBeTruthy();
      cleanup();
    }
  });

  it("turns to expired when its time passes", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-22T09:00:00Z") });
    await show(item(cardRow(card({ expires_at: "2026-12-22T09:05:00Z" }))));
    expect(screen.getByText("Open")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in the Dewee console" })).toBeTruthy();
  });

  it("speaks Vietnamese", async () => {
    await show(item(cardRow()), CLOUD, "vi");
    expect(screen.getByText("Yêu cầu cấp quyền")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Tiếp tục trong Dewee console" })).toBeTruthy();
  });

  it("is announced by its title when it comes in", async () => {
    const list = (messages: ChatMessage[]) => (
      <MessageList
        messages={messages}
        compact={false}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={{}}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
        label="Conversation"
      />
    );
    const first = mine("h1", "hi");
    const view = await show(list([first]));
    view.again(list([first, cardRow()]));
    expect(view.container.querySelector('[aria-live="polite"]')?.textContent).toBe(`Super Agent: ${CARD.title}`);
  });
});
