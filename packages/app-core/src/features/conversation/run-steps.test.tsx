// @vitest-environment jsdom
import {
  type AgentEvent,
  type Availability,
  type Capabilities,
  createFixtureTransport,
  createPreferences,
  type FeatureId,
  type FixtureHandler,
  type GateReason,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type ChatAction, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { ChatRoom } from "./room";
import type { ChatMessage } from "./types";
import { discardUnsettled } from "./unsettled";

const SESSION = "s-1";
const RUN = "run-7f3a";
const REPLY = "Đã gửi báo giá cho 3 nhà cung cấp.";

const agentsList: FixtureHandler = () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] });
const liveSessions: FixtureHandler = () => ({ sessions: [{ key: SESSION, agentId: "quote", label: "Supplier quotes" }] });

/** A chat turn the server answers on the stream: it names its run, writes the reply and ends. */
const send: FixtureHandler = (_params, emit) => {
  const base = { runId: RUN, sessionKey: SESSION, agentId: "quote" };
  emit("agent", { ...base, type: "run.started" });
  emit("agent", { ...base, type: "chunk", payload: { content: REPLY } });
  emit("agent", { ...base, type: "run.completed" });
  return { runId: RUN };
};

/** The served timeline as the hosts hand it to the screens (`mapRunTimeline`). */
const TIMELINE = {
  items: [
    { id: "i1", seq: 1, item_type: "tool.call", status: "completed", title: "Search suppliers", created_at: "2026-12-15T01:00:00Z" },
    { id: "i2", seq: 2, item_type: "assistant.message", status: "completed", title: "Reply", created_at: "2026-12-15T01:00:02Z" },
    { id: "i3", seq: 3, item_type: "run.status", status: "completed", created_at: "2026-12-15T01:00:03Z" },
  ],
};

/** A capability map with a gate reason, as the server's read reports it. */
function capabilities(map: Partial<Record<FeatureId, Availability>>, reasons: Partial<Record<FeatureId, GateReason>> = {}): Capabilities {
  return { get: (id) => map[id] ?? "gated", reason: (id) => reasons[id] };
}

const WORK_ON = capabilities({ chat: "live", tasks: "live" });

function setup(handlers: Record<string, FixtureHandler>, caps: Capabilities = WORK_ON, locale: "en" | "vi" = "en") {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport({
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => ({ messages: [] }),
      "chat.send": send,
      ...handlers,
    }),
    capabilities: caps,
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom /> }], { initialEntries: [`/chat/${SESSION}`] });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Sends one message; the agent's streamed reply lands under it. */
async function ask() {
  const box = await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Gửi báo giá" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await flush(50);
  expect(await screen.findByText(REPLY)).toBeTruthy();
}

const refuse = (code: string, relayCode: string) => () => {
  throw new RpcError({ code, message: relayCode, retryable: false, details: { relayCode } });
};

describe("an agent reply's steps", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("opens the served steps of the reply's own run, with its run id copyable", async () => {
    const timeline = vi.fn((_params: unknown) => TIMELINE);
    setup({ "run.timeline.get": timeline });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("Search suppliers")).toBeTruthy();
    expect(within(panel).getByText("Reply")).toBeTruthy();
    expect(timeline).toHaveBeenCalledTimes(1);
    expect(timeline.mock.calls[0]?.[0]).toMatchObject({ runId: RUN, limit: 200 });
    // The raw id stays behind Technical details, with a copy action.
    expect(within(panel).getByText("Technical details")).toBeTruthy();
    expect(within(panel).getByText(RUN)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Copy Run" })).toBeTruthy();
    // Escape from inside closes it and focus goes back to the reply's control.
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: /Close steps/ }));
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Steps of this reply" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "View steps" }));
  });

  it("offers nothing when the work group is off, and reads no steps", async () => {
    const timeline = vi.fn(() => TIMELINE);
    setup({ "run.timeline.get": timeline }, capabilities({ chat: "live", tasks: "gated" }, { tasks: "off" }));
    await flush(50);
    await ask();
    expect(screen.queryByRole("button", { name: "View steps" })).toBeNull();
    expect(timeline).not.toHaveBeenCalled();
  });

  it("offers nothing on a reply the server named no run for", async () => {
    const unnamed: FixtureHandler = (_params, emit) => {
      const base = { sessionKey: SESSION, agentId: "quote" };
      emit("agent", { ...base, type: "run.started" });
      emit("agent", { ...base, type: "chunk", payload: { content: REPLY } });
      emit("agent", { ...base, type: "run.completed" });
      return {};
    };
    setup({ "chat.send": unnamed, "run.timeline.get": () => TIMELINE });
    await flush(50);
    await ask();
    expect(screen.queryByRole("button", { name: "View steps" })).toBeNull();
  });

  it("explains signing in again when the sign-in lacks the work scope, without reading", async () => {
    const timeline = vi.fn(() => TIMELINE);
    setup({ "run.timeline.get": timeline }, capabilities({ chat: "live", tasks: "gated" }, { tasks: "scope-required" }));
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(within(panel).getByText("Sign in again to see steps")).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(timeline).not.toHaveBeenCalled();
  });

  it("explains signing in again when the read answers scope_required", async () => {
    setup({ "run.timeline.get": refuse("PERMISSION_DENIED", "scope_required") });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("Sign in again to see steps")).toBeTruthy();
    expect(within(panel).queryByText("You don't have access to this")).toBeNull();
  });

  it("says a refused read is not this person's to see, without a retry", async () => {
    setup({ "run.timeline.get": refuse("PERMISSION_DENIED", "forbidden") });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("You don't have access to this")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says when no steps are recorded, from an empty answer and from not_found, and checks again", async () => {
    setup({ "run.timeline.get": () => ({ items: [] }) });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(await screen.findByText("Dewee recorded no steps for this reply.")).toBeTruthy();
    cleanup();
    discardUnsettled();

    let reads = 0;
    setup({
      "run.timeline.get": () => {
        reads += 1;
        if (reads === 1)
          throw new RpcError({ code: "NOT_FOUND", message: "not_found", retryable: false, details: { relayCode: "not_found" } });
        return TIMELINE;
      },
    });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("No steps to show")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Check again" }));
    await flush(50);
    expect(await within(panel).findByText("Search suppliers")).toBeTruthy();
  });

  it("speaks Vietnamese", async () => {
    setup({ "run.timeline.get": () => TIMELINE }, WORK_ON, "vi");
    await flush(50);
    const box = await screen.findByRole("textbox");
    fireEvent.change(box, { target: { value: "Gửi báo giá" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush(50);
    fireEvent.click(await screen.findByRole("button", { name: "Xem các bước" }));
    await flush(50);
    expect(screen.getByRole("complementary", { name: "Các bước của câu trả lời này" })).toBeTruthy();
  });
});

describe("a streamed reply's run id", () => {
  const at = 1_700_000_000_000;
  const event = (type: AgentEvent["type"], runId: string | undefined, payload?: AgentEvent["payload"]): ChatAction => ({
    type: "event",
    event: { type, runId, sessionKey: SESSION, agentId: "quote", payload },
    sessionKey: SESSION,
    agentName: "Quote",
    at,
  });
  const stream = (runId: string | undefined, text = REPLY) =>
    [event("run.started", runId), event("chunk", runId, { content: text }), event("run.completed", runId)].reduce(
      chatReducer,
      initialChatState,
    );
  const agentRow = (id: string, text: string): ChatMessage => ({ id, author: { kind: "agent", name: "Quote" }, text });

  it("is kept on the reply, and on its history copy once history holds it", () => {
    const streamed = stream(RUN);
    expect(visibleMessages(streamed).at(-1)?.runId).toBe(RUN);
    const later = chatReducer(streamed, { type: "history", messages: [agentRow("m0", "Earlier answer"), agentRow("m1", REPLY)] });
    const shown = visibleMessages(later);
    expect(shown.map((m) => [m.id, m.runId])).toEqual([
      ["m0", undefined],
      ["m1", RUN],
    ]);
    // Read again: the copy keeps its run while this state lasts.
    const again = chatReducer(later, { type: "history", messages: [agentRow("m0", "Earlier answer"), agentRow("m1", REPLY)] });
    expect(visibleMessages(again).at(-1)?.runId).toBe(RUN);
    // A new conversation or account forgets it.
    expect(chatReducer(again, { type: "reset" }).replyRuns).toBeUndefined();
  });

  it("is never made up: no run id, or one no host would carry, leaves the reply without one", () => {
    expect(visibleMessages(stream(undefined)).at(-1)?.runId).toBeUndefined();
    expect(visibleMessages(stream("..")).at(-1)?.runId).toBeUndefined();
    expect(visibleMessages(stream("a/b")).at(-1)?.runId).toBeUndefined();
  });

  it("goes to no history row with other words", () => {
    const later = chatReducer(stream(RUN), { type: "history", messages: [agentRow("m1", "Something else")] });
    expect(visibleMessages(later).every((m) => m.runId === undefined)).toBe(true);
  });
});
