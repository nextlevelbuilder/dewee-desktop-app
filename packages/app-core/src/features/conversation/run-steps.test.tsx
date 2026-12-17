// @vitest-environment jsdom
import {
  type AgentEvent,
  type Availability,
  type Capabilities,
  type ConnectionState,
  createFixtureTransport,
  createPreferences,
  Emitter,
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
import { type ChatAction, type ChatState, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { ChatRoom } from "./room";
import type { ChatMessage } from "./types";
import { discardUnsettled } from "./unsettled";

const SESSION = "s-1";
const RUN = "run-7f3a";
const REPLY = "Đã gửi báo giá cho 3 nhà cung cấp.";

const agentsList: FixtureHandler = () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] });
const OTHER = "s-2";
const liveSessions: FixtureHandler = () => ({
  sessions: [
    { key: SESSION, agentId: "quote", label: "Supplier quotes" },
    { key: OTHER, agentId: "quote", label: "Shipping" },
  ],
});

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

/** A capability map the test changes, as the server's read does (a recheck after a refusal). */
function mutableCapabilities() {
  let map: Partial<Record<FeatureId, Availability>> = { chat: "live", tasks: "live" };
  let reasons: Partial<Record<FeatureId, GateReason>> = {};
  let revision = 0;
  const listeners = new Set<() => void>();
  const caps: Capabilities = {
    get: (id) => map[id] ?? "gated",
    reason: (id) => reasons[id],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revision: () => revision,
  };
  const set = (next: Partial<Record<FeatureId, Availability>>, why: Partial<Record<FeatureId, GateReason>> = {}) => {
    map = next;
    reasons = why;
    revision += 1;
    for (const l of listeners) l();
  };
  return { caps, set };
}

function setup(
  handlers: Record<string, FixtureHandler>,
  caps: Capabilities = WORK_ON,
  locale: "en" | "vi" = "en",
  compact = false,
  path = `/chat/${SESSION}`,
) {
  const base = createFixtureTransport({
    "sessions.list": liveSessions,
    "agents.list": agentsList,
    "chat.history": () => ({ messages: [] }),
    "chat.send": send,
    ...handlers,
  });
  // The connection as the transport reports it; a reconnect reads history again.
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const setConnection = (next: ConnectionState) => {
    state = next;
    states.emit(next);
  };
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: { ...base, state: () => state, onState: (l) => states.on(l) },
    capabilities: caps,
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  useSession.getState().setSession(ME, LIVE);
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom forceCompact={compact} /> }], {
    initialEntries: [path],
  });
  render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return { router, setConnection };
}

const ME = { id: "me-1", name: "Duy" };
const LIVE = { id: "ws-live", name: "Live" };
const stepsPanel = () => screen.queryByRole("complementary", { name: "Steps of this reply" });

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

  it("says no steps are recorded yet when only the run's start is, without claiming it ended", async () => {
    const started = { items: [{ id: "s0", seq: 0, item_type: "run.status", status: "started", created_at: "2026-12-15T01:00:00Z" }] };
    setup({ "run.timeline.get": () => started });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("No steps yet")).toBeTruthy();
    expect(within(panel).getByText(/hasn't recorded any steps for this reply yet/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("says when no steps are recorded, from an empty answer and from not_found, and checks again", async () => {
    // Only the run's start and end so far: none of it is a step, and the rest may still be saving.
    const ends = { items: TIMELINE.items.filter((i) => i.item_type === "run.status") };
    let endReads = 0;
    setup({
      "run.timeline.get": () => {
        endReads += 1;
        return endReads === 1 ? ends : TIMELINE;
      },
    });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const endsPanel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(endsPanel).findByText("No steps yet")).toBeTruthy();
    expect(within(endsPanel).getByText(/some may still be on their way/)).toBeTruthy();
    fireEvent.click(within(endsPanel).getByRole("button", { name: "Check again" }));
    await flush(50);
    expect(await within(endsPanel).findByText("Search suppliers")).toBeTruthy();
    cleanup();
    discardUnsettled();

    // An answer whose every entry was unreadable (the server never answers with none): not "no steps".
    setup({ "run.timeline.get": () => ({ items: [{ seq: 1, item_type: "tool.call" }] }) });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(await screen.findByText("Dewee answered, but none of the steps it sent could be read here.")).toBeTruthy();
    expect(screen.queryByText("No steps yet")).toBeNull();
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

  it("says in Vietnamese that no steps are recorded yet when only the run's start is", async () => {
    const started = { items: [{ id: "s0", seq: 0, item_type: "run.status", status: "started", created_at: "2026-12-15T01:00:00Z" }] };
    setup({ "run.timeline.get": () => started }, WORK_ON, "vi");
    await flush(50);
    const box = await screen.findByRole("textbox");
    fireEvent.change(box, { target: { value: "Gửi báo giá" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush(50);
    fireEvent.click(await screen.findByRole("button", { name: "Xem các bước" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Các bước của câu trả lời này" });
    expect(await within(panel).findByText("Chưa có bước nào")).toBeTruthy();
    expect(within(panel).getByText(/chưa ghi nhận bước nào cho câu trả lời này, ngoài lúc bắt đầu và kết thúc/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Kiểm tra lại" })).toBeTruthy();
  });

  it("opens as a dialog on a narrow window", async () => {
    setup({ "run.timeline.get": () => TIMELINE }, WORK_ON, "en", true);
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const dialog = screen.getByRole("dialog", { name: "Steps of this reply" });
    expect(await within(dialog).findByText("Search suppliers")).toBeTruthy();
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Steps of this reply" })).toBeNull();
  });

  it("explains signing in again for the desktop host's scope_required too", async () => {
    setup({
      "run.timeline.get": () => {
        throw new RpcError({
          code: "PERMISSION_DENIED",
          message: "scope_required",
          details: { relay_code: "scope_required", status: 403 },
        });
      },
    });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(await screen.findByText("Sign in again to see steps")).toBeTruthy();
  });

  it("offers nothing in a demo build, whose runs have no recorded steps", async () => {
    const timeline = vi.fn(() => TIMELINE);
    setup({ "run.timeline.get": timeline }, capabilities({ chat: "live", tasks: "demo" }));
    await flush(50);
    await ask();
    expect(screen.queryByRole("button", { name: "View steps" })).toBeNull();
    expect(timeline).not.toHaveBeenCalled();
  });

  it("follows the capability map while open: a recheck in flight, off, then live again", async () => {
    const timeline = vi.fn(() => TIMELINE);
    const map = mutableCapabilities();
    setup({ "run.timeline.get": timeline }, map.caps);
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    expect(await within(panel).findByText("Search suppliers")).toBeTruthy();
    act(() => map.set({ chat: "live", tasks: "gated" }, { tasks: "pending" }));
    expect(within(panel).queryByText("Search suppliers")).toBeNull();
    act(() => map.set({ chat: "live", tasks: "gated" }, { tasks: "off" }));
    expect(within(panel).getByText("Steps aren't available")).toBeTruthy();
    act(() => map.set({ chat: "live", tasks: "live" }));
    await flush(50);
    expect(await within(panel).findByText("Search suppliers")).toBeTruthy();
    // No read loop: at most one read again after the work group came back.
    await flush(5_000);
    expect(timeline.mock.calls.length).toBeLessThanOrEqual(2);
  });

  /** Opens the steps of the one streamed reply and waits for them. */
  async function openSteps() {
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(await within(stepsPanel() as HTMLElement).findByText("Search suppliers")).toBeTruthy();
  }

  it("closes for good on a switch to another conversation: coming back does not reopen it", async () => {
    const { router } = setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    await openSteps();
    await act(() => router.navigate(`/chat/${OTHER}`));
    await flush(50);
    expect(stepsPanel()).toBeNull();
    await act(() => router.navigate(`/chat/${SESSION}`));
    await flush(50);
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeTruthy();
    expect(stepsPanel()).toBeNull();
    expect(document.querySelector(".cv-room.has-panel")).toBeNull();
  });

  it("closes for good on a switch to another workspace, another account, or a sign-out", async () => {
    setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    const away = [
      () => useSession.getState().setSession(ME, { id: "ws-other", name: "Other" }),
      () => useSession.getState().setSession({ id: "me-2", name: "Lan" }, LIVE),
      () => useSession.getState().setSession(null, null),
    ];
    for (const leave of away) {
      await openSteps();
      act(leave);
      await flush(50);
      expect(stepsPanel()).toBeNull();
      act(() => useSession.getState().setSession(ME, LIVE));
      await flush(50);
      expect(await screen.findByRole("textbox", { name: "Message" })).toBeTruthy();
      expect(stepsPanel()).toBeNull();
    }
  });

  it("swaps with a mini-app: one side panel at a time, and the one replaced does not come back", async () => {
    const { router } = setup({ "run.timeline.get": () => TIMELINE }, WORK_ON, "en", false, `/chat/${SESSION}?app=lich`);
    await flush(50);
    expect(document.querySelectorAll("aside.apppanel")).toHaveLength(1);
    // Steps take the place of the app.
    await openSteps();
    expect(router.state.location.search).not.toContain("app=");
    expect(document.querySelectorAll("aside.apppanel")).toHaveLength(1);
    // An app opened by a link or Back takes the place of the steps, and closing it leaves none.
    await act(() => router.navigate(`/chat/${SESSION}?app=lich`));
    await flush(50);
    expect(stepsPanel()).toBeNull();
    expect(document.querySelectorAll("aside.apppanel")).toHaveLength(1);
    await act(() => router.navigate(`/chat/${SESSION}`));
    await flush(50);
    expect(document.querySelectorAll("aside.apppanel")).toHaveLength(0);
    expect(stepsPanel()).toBeNull();
  });

  it("moves to another reply's steps, and closing returns focus to that reply's control", async () => {
    let n = 0;
    const twoRuns: FixtureHandler = (_params, emit) => {
      n += 1;
      const base = { runId: `run-${n}`, sessionKey: SESSION, agentId: "quote" };
      emit("agent", { ...base, type: "run.started" });
      emit("agent", { ...base, type: "chunk", payload: { content: `Reply ${n}` } });
      emit("agent", { ...base, type: "run.completed" });
      return { runId: base.runId };
    };
    const timeline = vi.fn((_params: unknown) => TIMELINE);
    setup({ "chat.send": twoRuns, "run.timeline.get": timeline });
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    for (const text of ["one", "two"]) {
      fireEvent.change(box, { target: { value: text } });
      fireEvent.keyDown(box, { key: "Enter" });
      await flush(50);
    }
    const [first, second] = screen.getAllByRole("button", { name: "View steps" });
    // Each control is told apart by the reply it belongs to.
    expect(first?.getAttribute("aria-describedby")).toBeTruthy();
    expect(first?.getAttribute("aria-describedby")).not.toBe(second?.getAttribute("aria-describedby"));
    fireEvent.click(first as HTMLElement);
    await flush(50);
    (second as HTMLElement).focus();
    fireEvent.click(second as HTMLElement);
    await flush(50);
    const panel = stepsPanel() as HTMLElement;
    expect(timeline.mock.calls.map((c) => (c[0] as { runId: string }).runId)).toEqual(["run-1", "run-2"]);
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: /Close steps/ }));
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(stepsPanel()).toBeNull();
    expect(document.activeElement).toBe(second);
  });

  it("returns focus to the composer when the reply re-rendered as its history copy meanwhile", async () => {
    let held = false;
    const history: FixtureHandler = () => ({
      messages: held
        ? [
            { id: "m0", role: "user", content: "Gửi báo giá", author: { id: ME.id, name: ME.name } },
            { id: "m1", role: "assistant", content: REPLY },
          ]
        : [],
    });
    const { setConnection } = setup({ "chat.history": history, "run.timeline.get": () => TIMELINE });
    await flush(50);
    await openSteps();
    const opener = screen.getByRole("button", { name: "View steps" });
    // History now holds the reply; a reconnect reads it, and the copy keeps the reply's run.
    held = true;
    act(() => setConnection("offline"));
    act(() => setConnection("connected"));
    await flush(50);
    expect(opener.isConnected).toBe(false);
    expect(screen.getByRole("button", { name: "View steps" })).toBeTruthy();
    fireEvent.keyDown(within(stepsPanel() as HTMLElement).getByRole("button", { name: /Close steps/ }), { key: "Escape" });
    expect(stepsPanel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("says when the run has more steps than were read", async () => {
    setup({ "run.timeline.get": () => ({ ...TIMELINE, more: true }) });
    await flush(50);
    await openSteps();
    expect(within(stepsPanel() as HTMLElement).getByText("Dewee recorded more steps for this run than are shown here.")).toBeTruthy();
    cleanup();
    discardUnsettled();
    // The run's end lies past the page: its open tool call is not called in progress.
    const cut = { items: TIMELINE.items.filter((i) => i.item_type === "tool.call"), more: true };
    setup({ "run.timeline.get": () => cut });
    await flush(50);
    await openSteps();
    const panel = stepsPanel() as HTMLElement;
    expect(within(panel).getByText(/outcome in the steps not shown/)).toBeTruthy();
    expect(within(panel).queryByText(/in progress/)).toBeNull();
    cleanup();
    discardUnsettled();
    setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    await openSteps();
    expect(within(stepsPanel() as HTMLElement).queryByText(/more steps for this run/)).toBeNull();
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
  const agentRow = (id: string, text: string): ChatMessage => ({ id, author: { kind: "agent", name: "Quote" }, text });
  /** The conversation as opened: its history read once. */
  const opened = (rows: ChatMessage[] = []) => chatReducer(initialChatState, { type: "history", messages: rows });
  const stream = (runId: string | undefined, text = REPLY, from = opened()) =>
    [event("run.started", runId), event("chunk", runId, { content: text }), event("run.completed", runId)].reduce(chatReducer, from);
  const read = (state: ChatState, rows: ChatMessage[]) => chatReducer(state, { type: "history", messages: rows });
  const runs = (state: ChatState) => visibleMessages(state).map((m) => [m.id, m.runId]);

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

  it("never goes to an earlier reply with the same words, only to its own copy once history holds it", () => {
    // History already holds an earlier "Done." when the new "Done." is streamed.
    const streamed = stream(RUN, "Done.", opened([agentRow("m0", "Done.")]));
    // A read that does not hold the new reply yet: the earlier one stays without a run.
    const early = chatReducer(streamed, { type: "history", messages: [agentRow("m0", "Done.")] });
    expect(visibleMessages(early).map((m) => [m.id, m.runId])).toEqual([["m0", undefined]]);
    // Once history holds it, only the newest copy gets the run.
    const held = chatReducer(early, { type: "history", messages: [agentRow("m0", "Done."), agentRow("m1", "Done.")] });
    expect(visibleMessages(held).map((m) => [m.id, m.runId])).toEqual([
      ["m0", undefined],
      ["m1", RUN],
    ]);
  });

  it("is not carried over when the reply was streamed before history was first read", () => {
    // The composer works while history is still loading (or its read failed): the count of
    // earlier replies with these words is unknown, so the reply keeps its run only while streamed.
    const streamed = stream(RUN, "Done.", initialChatState);
    expect(visibleMessages(streamed).at(-1)?.runId).toBe(RUN);
    // The first read holds an earlier "Done." but not this one: the earlier one gets nothing.
    const first = read(streamed, [agentRow("m0", "Done.")]);
    expect(runs(first)).toEqual([["m0", undefined]]);
    // Nor does any copy once this reply lands: no steps rather than another reply's.
    expect(runs(read(first, [agentRow("m0", "Done."), agentRow("m1", "Done.")]))).toEqual([
      ["m0", undefined],
      ["m1", undefined],
    ]);
  });

  it("goes to no copy once another reply with the same words lands too, since which is whose cannot be told", () => {
    const streamed = stream(RUN, "Done.");
    // Another reply with these words (a room member's run, another device) lands after this one.
    expect(runs(read(streamed, [agentRow("m1", "Done."), agentRow("m2", "Done.")]))).toEqual([
      ["m1", undefined],
      ["m2", undefined],
    ]);
  });

  it("can sit on one other reply with the same words only while this reply is not stored, then leaves it", () => {
    const streamed = stream(RUN, "Done.");
    // Another "Done." is stored first and this reply is not yet: the one copy looks like its own.
    // This is the known limit of matching by words (history rows carry no run id).
    const early = read(streamed, [agentRow("m1", "Done.")]);
    expect(runs(early)).toEqual([["m1", RUN]]);
    // Once this reply lands too, the copies outnumber the runs and neither gets it.
    expect(runs(read(early, [agentRow("m1", "Done."), agentRow("m2", "Done.")]))).toEqual([
      ["m1", undefined],
      ["m2", undefined],
    ]);
  });

  it("goes to no copy when history's window dropped an earlier identical reply and two new ones landed", () => {
    // History held an earlier "Done." when this reply was streamed.
    const streamed = stream("run-aaa", "Done.", opened([agentRow("c0", "Done.")]));
    // A later read no longer holds c0 (the window moved on), but holds this reply's copy and
    // another identical reply after it: which one is this reply's cannot be told.
    expect(runs(read(streamed, [agentRow("c1", "Done."), agentRow("other", "Done.")]))).toEqual([
      ["c1", undefined],
      ["other", undefined],
    ]);
  });

  it("still finds its own copy when history's window dropped an earlier identical reply", () => {
    const streamed = stream("run-aaa", "Done.", opened([agentRow("c0", "Done.")]));
    expect(runs(read(streamed, [agentRow("c1", "Done.")]))).toEqual([["c1", "run-aaa"]]);
  });

  it("takes a row at a held position for a new copy when its stored time differs (the log started over)", () => {
    const streamed = stream("run-aaa", "Done.", opened([{ ...agentRow("m0", "Done."), at: 1 }]));
    expect(runs(read(streamed, [{ ...agentRow("m0", "Done."), at: 1 }]))).toEqual([["m0", undefined]]);
    expect(runs(read(streamed, [{ ...agentRow("m0", "Done."), at: 2 }]))).toEqual([["m0", "run-aaa"]]);
  });

  it("keeps each of two identical consecutive replies on its own run", () => {
    const rows = [agentRow("m1", "Done."), agentRow("m2", "Done.")];
    // Both streamed before history held either copy.
    const both = stream("run-b", "Done.", stream("run-a", "Done."));
    // Only one copy landed so far: it could be either reply's, so it gets neither run yet.
    expect(runs(read(both, [rows[0] as ChatMessage]))).toEqual([["m1", undefined]]);
    expect(runs(read(both, rows))).toEqual([
      ["m1", "run-a"],
      ["m2", "run-b"],
    ]);
    // History read between them, holding the first copy when the second was streamed.
    const between = stream("run-b", "Done.", read(stream("run-a", "Done."), [rows[0] as ChatMessage]));
    expect(runs(read(between, rows))).toEqual([
      ["m1", "run-a"],
      ["m2", "run-b"],
    ]);
  });

  it("keeps a later identical reply's run on its copy once history's window drops the earlier reply's copy", () => {
    const a = read(stream("run-aaa", "Done.", opened([agentRow("m0", "Hi")])), [agentRow("m0", "Hi"), agentRow("m1", "Done.")]);
    const b = read(stream("run-bbb", "Done.", a), [
      agentRow("m0", "Hi"),
      agentRow("m1", "Done."),
      agentRow("m2", "Hi"),
      agentRow("m3", "Done."),
    ]);
    expect(runs(b)).toEqual([
      ["m0", undefined],
      ["m1", "run-aaa"],
      ["m2", undefined],
      ["m3", "run-bbb"],
    ]);
    // The window moves on past m1: run-aaa's copy left it, so m3 keeps its own run.
    const shifted = read(b, [agentRow("m2", "Hi"), agentRow("m3", "Done.")]);
    expect(runs(shifted)).toEqual([
      ["m2", undefined],
      ["m3", "run-bbb"],
    ]);
    // Read again: the same window keeps it, and a read that holds m1 again gives each its own run.
    expect(runs(read(shifted, [agentRow("m2", "Hi"), agentRow("m3", "Done.")]))).toEqual([
      ["m2", undefined],
      ["m3", "run-bbb"],
    ]);
    expect(runs(read(shifted, [agentRow("m1", "Done."), agentRow("m2", "Hi"), agentRow("m3", "Done.")]))).toEqual([
      ["m1", "run-aaa"],
      ["m2", undefined],
      ["m3", "run-bbb"],
    ]);
    // A later identical reply from someone else still leaves both copies without a run.
    expect(runs(read(shifted, [agentRow("m2", "Hi"), agentRow("m3", "Done."), agentRow("m4", "Done.")]))).toEqual([
      ["m2", undefined],
      ["m3", undefined],
      ["m4", undefined],
    ]);
  });

  it("never gives a reply whose copy left the window another row with its words", () => {
    const a = read(stream("run-aaa", "Done."), [agentRow("m1", "Done.")]);
    expect(runs(a)).toEqual([["m1", "run-aaa"]]);
    // m1 slid out and another "Done." (not streamed here) is the only copy in the window.
    expect(runs(read(a, [agentRow("m2", "Hi"), agentRow("m3", "Done.")]))).toEqual([
      ["m2", undefined],
      ["m3", undefined],
    ]);
  });

  it("keeps a later identical reply that holds no row yet from taking one alone once an earlier reply's copy left the window", () => {
    const a = read(stream("run-aaa", "Done."), [agentRow("m1", "Done.")]);
    expect(runs(a)).toEqual([["m1", "run-aaa"]]);
    // run-bbb is streamed while history holds m1, and is not stored yet.
    const b = stream("run-bbb", "Done.", a);
    // m1 slid out and m3 is a "Done." new to both replies: someone else's, or run-bbb's own copy
    // landing in the same read in which m1 leaves. Which cannot be told, so it gets no run.
    const shifted = read(b, [agentRow("m2", "Hi"), agentRow("m3", "Done.")]);
    expect(runs(shifted)).toEqual([
      ["m2", undefined],
      ["m3", undefined],
    ]);
    // A read that holds m1 again gives run-aaa its copy back; m3 is then the one new copy for the
    // one reply not stored yet, which is the documented limit with both copies in the window.
    expect(runs(read(shifted, [agentRow("m1", "Done."), agentRow("m2", "Hi"), agentRow("m3", "Done.")]))).toEqual([
      ["m1", "run-aaa"],
      ["m2", undefined],
      ["m3", "run-bbb"],
    ]);
    // Two new copies against the one reply still in the window: another landed, so neither gets a run.
    const landed = read(shifted, [agentRow("m3", "Done."), agentRow("m4", "Done.")]);
    expect(runs(landed)).toEqual([
      ["m3", undefined],
      ["m4", undefined],
    ]);
    // run-bbb was stopped or never stored: m3 stays without its steps on every later read.
    expect(runs(read(landed, [agentRow("m3", "Done.")]))).toEqual([["m3", undefined]]);
  });

  it("keeps a matched reply on its own copy when a third identical reply lands as the first copy leaves the window", () => {
    const a = read(stream("run-aaa", "Done.", opened([agentRow("m0", "Hi")])), [agentRow("m0", "Hi"), agentRow("m1", "Done.")]);
    const b = read(stream("run-bbb", "Done.", a), [
      agentRow("m0", "Hi"),
      agentRow("m1", "Done."),
      agentRow("m2", "Hi"),
      agentRow("m3", "Done."),
    ]);
    // run-ccc is streamed while history holds m1 and m3.
    const c = stream("run-ccc", "Done.", b);
    // Control: with m1 still in the window, each copy gets its own run.
    expect(runs(read(c, [agentRow("m1", "Done."), agentRow("m2", "Hi"), agentRow("m3", "Done."), agentRow("m5", "Done.")]))).toEqual([
      ["m1", "run-aaa"],
      ["m2", undefined],
      ["m3", "run-bbb"],
      ["m5", "run-ccc"],
    ]);
    // m1 leaves in the same read in which m5 lands: run-bbb keeps m3, and m5, which could be
    // run-ccc's or run-aaa's real copy, gets no run rather than another reply's.
    const shifted = read(c, [agentRow("m2", "Hi"), agentRow("m3", "Done."), agentRow("m5", "Done.")]);
    expect(runs(shifted)).toEqual([
      ["m2", undefined],
      ["m3", "run-bbb"],
      ["m5", undefined],
    ]);
    const again = read(shifted, [agentRow("m3", "Done."), agentRow("m5", "Done.")]);
    expect(runs(again)).toEqual([
      ["m3", "run-bbb"],
      ["m5", undefined],
    ]);
    // m3 leaves too: run-bbb is set aside and m5 still gets no other reply's run.
    expect(runs(read(again, [agentRow("m5", "Done.")]))).toEqual([["m5", undefined]]);
  });

  it("forgets a reply's earlier match once its own copy lands beside another, so that copy keeps its run after the other slides out", () => {
    const streamed = stream(RUN, "Done.");
    // Another "Done." lands first and looks like this reply's copy (the known limit).
    const early = read(streamed, [agentRow("m1", "Done.")]);
    expect(runs(early)).toEqual([["m1", RUN]]);
    const both = read(early, [agentRow("m1", "Done."), agentRow("m2", "Done.")]);
    expect(runs(both)).toEqual([
      ["m1", undefined],
      ["m2", undefined],
    ]);
    // m1 leaves the window: m2 is this reply's only new copy, as before.
    expect(runs(read(both, [agentRow("m2", "Done.")]))).toEqual([["m2", RUN]]);
  });

  it("is forgotten on reload: a fresh state reads the same history with no run ids", () => {
    const shown = read(stream("run-aaa", "Done."), [agentRow("m1", "Done.")]);
    expect(runs(shown)).toEqual([["m1", "run-aaa"]]);
    const reloaded = read(chatReducer(shown, { type: "reset" }), [agentRow("m1", "Done.")]);
    expect(reloaded.replyRuns).toBeUndefined();
    expect(runs(reloaded)).toEqual([["m1", undefined]]);
  });

  it("gives a stopped reply that was never stored no copy, nor a later identical reply's copy it could own too", () => {
    const base = opened([agentRow("m0", "Done.")]);
    // Stopped before it was stored: its run is remembered, its copy never comes.
    const stopped = [event("run.started", "run-a"), event("chunk", "run-a", { content: "Done." }), event("run.cancelled", "run-a")].reduce(
      chatReducer,
      base,
    );
    const between = read(stopped, [agentRow("m0", "Done.")]);
    const again = stream("run-b", "Done.", between);
    // m1 is new to both replies, and only one of them was stored: which one cannot be told.
    expect(runs(read(again, [agentRow("m0", "Done."), agentRow("m1", "Done.")]))).toEqual([
      ["m0", undefined],
      ["m1", undefined],
    ]);
  });
});
