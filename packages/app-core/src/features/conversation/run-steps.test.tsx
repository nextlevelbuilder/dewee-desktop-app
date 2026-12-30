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
  mapRunTimeline,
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
import { RunStepsPanel } from "./run-steps-panel";
import { useStepsWidth } from "./steps-panel-resize";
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
    useStepsWidth.setState({ width: 340 });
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
    // Not the Escape that cancels a word in an input method, which WebKit marks only with code 229.
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("complementary", { name: "Steps of this reply" })).toBeTruthy();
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
    expect(within(panel).queryByText(/\bend\b/)).toBeNull();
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
    expect(screen.getByRole("separator", { name: "Đổi độ rộng bảng các bước" }).getAttribute("aria-valuetext")).toBe("Rộng 340 pixel");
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
    expect(within(panel).getByText(/chưa ghi nhận bước nào cho câu trả lời này\. Các bước/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Kiểm tra lại" })).toBeTruthy();
  });

  it("opens as a full-height sheet on a narrow window, and gives focus back on Escape", async () => {
    setup({ "run.timeline.get": () => TIMELINE }, WORK_ON, "en", true);
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const dialog = screen.getByRole("dialog", { name: "Steps of this reply" });
    expect(dialog.classList.contains("full")).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).queryByRole("separator")).toBeNull();
    expect(await within(dialog).findByText("Search suppliers")).toBeTruthy();
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Steps of this reply" })).toBeNull();
    // The click left focus on the page, as Safari does: the opener is still the way back.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "View steps" }));
  });

  it("closes the sheet for good on a switch to another conversation", async () => {
    const { router } = setup({ "run.timeline.get": () => TIMELINE }, WORK_ON, "en", true);
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(screen.getByRole("dialog", { name: "Steps of this reply" })).toBeTruthy();
    for (const to of [OTHER, SESSION]) {
      await act(() => router.navigate(`/chat/${to}`));
      await flush(50);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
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

  const edge = () => screen.getByRole("separator", { name: "Resize steps panel" });
  const widthNow = () => {
    const shown = Number(edge().getAttribute("aria-valuenow"));
    expect((stepsPanel() as HTMLElement).style.getPropertyValue("--inspector-w")).toBe(`${shown}px`);
    return shown;
  };

  it("resizes with the keyboard between its limits, and keeps the width when opened again", async () => {
    setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    await openSteps();
    expect(edge().getAttribute("aria-controls")).toBe(stepsPanel()?.id);
    expect([edge().getAttribute("aria-valuemin"), edge().getAttribute("aria-valuemax")]).toEqual(["340", "480"]);
    expect(widthNow()).toBe(340);
    const press = (key: string, mods = {}) => fireEvent.keyDown(edge(), { key, ...mods });
    press("ArrowRight");
    expect(widthNow()).toBe(340);
    press("ArrowLeft");
    expect(widthNow()).toBe(360);
    // Alt+Left belongs to the browser.
    expect(press("ArrowLeft", { altKey: true })).toBe(true);
    expect(widthNow()).toBe(360);
    press("End");
    press("ArrowLeft");
    expect(widthNow()).toBe(480);
    press("Home");
    expect(widthNow()).toBe(340);
    press("ArrowLeft");
    press("Escape");
    expect(stepsPanel()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    expect(widthNow()).toBe(360);
  });

  it("opens the newest reply's steps from the keyboard, and closes them with the same key", async () => {
    setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    await ask();
    const panelKey = () => fireEvent.keyDown(window, { key: "|", code: "Backslash", ctrlKey: true, shiftKey: true });
    act(() => void panelKey());
    await flush(50);
    expect(await within(stepsPanel() as HTMLElement).findByText("Search suppliers")).toBeTruthy();
    act(() => void panelKey());
    expect(stepsPanel()).toBeNull();
  });

  it("resizes by dragging its edge, and only while the pointer that took it is down", async () => {
    setup({ "run.timeline.get": () => TIMELINE });
    await flush(50);
    await openSteps();
    const at = (clientX: number, pointerId = 1) => ({ clientX, pointerId, button: 0 });
    fireEvent.pointerMove(edge(), at(500));
    expect(widthNow()).toBe(340);
    fireEvent.pointerDown(edge(), at(600));
    fireEvent.pointerMove(edge(), at(530));
    expect(widthNow()).toBe(410);
    fireEvent.pointerMove(edge(), at(400, 2));
    expect(widthNow()).toBe(410);
    fireEvent.pointerMove(edge(), at(100));
    expect(widthNow()).toBe(480);
    fireEvent.pointerMove(edge(), at(550));
    expect(widthNow()).toBe(390);
    fireEvent.pointerUp(edge(), at(550));
    fireEvent.pointerMove(edge(), at(500));
    expect(widthNow()).toBe(390);
  });

  it("leaves the conversation a usable width, and takes the chosen width back once there is room", async () => {
    let room = 1200;
    const size = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => room);
    try {
      setup({ "run.timeline.get": () => TIMELINE });
      await flush(50);
      await openSteps();
      fireEvent.keyDown(edge(), { key: "End" });
      expect(widthNow()).toBe(480);
      const resizeTo = (width: number) => {
        room = width;
        act(() => void window.dispatchEvent(new Event("resize")));
      };
      resizeTo(780);
      expect(edge().getAttribute("aria-valuemax")).toBe("420");
      expect(widthNow()).toBe(420);
      // Pushing against the smaller limit moves nothing, and does not replace the wider choice.
      fireEvent.keyDown(edge(), { key: "ArrowLeft" });
      fireEvent.keyDown(edge(), { key: "End" });
      expect(widthNow()).toBe(420);
      const at = (clientX: number, pointerId: number) => ({ clientX, pointerId, button: 0 });
      fireEvent.pointerDown(edge(), at(600, 1));
      // No room to choose: the panel keeps its minimum and offers no edge to move.
      resizeTo(650);
      expect(screen.queryByRole("separator", { name: "Resize steps panel" })).toBeNull();
      expect(stepsPanel()?.style.getPropertyValue("--inspector-w")).toBe("340px");
      resizeTo(1200);
      expect(widthNow()).toBe(480);
      // The drag ended with the edge, so another pointer can take it.
      fireEvent.pointerDown(edge(), at(600, 2));
      fireEvent.pointerMove(edge(), at(650, 2));
      expect(widthNow()).toBe(430);
    } finally {
      size.mockRestore();
    }
  });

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

  it("returns focus to the composer when only the screen's frame had it on opening", () => {
    // The shell focuses the frame after a navigation: no control opened the panel.
    const frame = document.body.appendChild(document.createElement("div"));
    frame.className = "shell-route";
    frame.tabIndex = -1;
    frame.innerHTML = '<div class="cv-room"><div class="cv-main"><textarea></textarea></div></div>';
    frame.focus();
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      transport: createFixtureTransport({ "run.timeline.get": () => TIMELINE }),
      capabilities: WORK_ON,
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    const panel = <RunStepsPanel runId={RUN} onClose={() => {}} />;
    const { unmount } = render(
      <RuntimeProvider runtime={runtime}>
        <RouterProvider router={createMemoryRouter([{ path: "/", element: panel }])} />
      </RuntimeProvider>,
    );
    expect(stepsPanel()?.contains(document.activeElement)).toBe(true);
    unmount();
    expect(document.activeElement).toBe(frame.querySelector("textarea"));
    frame.remove();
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

describe("one step's detail", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("opens what the server shares about a step from the relay's shape: one row per tool call, inputs said not shared", async () => {
    // The hosts' relay sends no tool call id and no preview: a call and its result share a tool name.
    const raw = {
      has_more: false,
      items: [
        { id: "i1", seq: 1, type: "tool.call", status: "running", tool_name: "read_image", created_at: "2026-12-15T01:00:00Z" },
        { id: "i2", seq: 2, type: "tool.result", status: "completed", tool_name: "read_image", created_at: "2026-12-15T01:00:02Z" },
        { id: "i3", seq: 3, type: "tool.call", status: "running", tool_name: "write_file", created_at: "2026-12-15T01:00:03Z" },
        { id: "i4", seq: 4, type: "tool.result", status: "failed", tool_name: "write_file", created_at: "2026-12-15T01:00:04Z" },
        { id: "i6", seq: 5, type: "tool.call", status: "running", tool_name: "session_tasks", created_at: "2026-12-15T01:00:05Z" },
        { id: "i5", seq: 6, type: "run.status", status: "completed", created_at: "2026-12-15T01:00:05Z" },
      ],
    };
    setup({ "run.timeline.get": () => mapRunTimeline(raw) });
    await flush(50);
    await ask();
    fireEvent.click(screen.getByRole("button", { name: "View steps" }));
    await flush(50);
    const panel = screen.getByRole("complementary", { name: "Steps of this reply" });
    const read = await within(panel).findByRole("button", { name: "read_image" });
    expect(within(panel).getAllByRole("button", { name: /read_image|write_file/ })).toHaveLength(2);
    // A call with no result of its own, closed by the run's end, does not claim "Done".
    const open = within(panel).getByRole("button", { name: "session_tasks" });
    fireEvent.click(open);
    const od = within(document.getElementById(open.getAttribute("aria-controls") ?? "") as HTMLElement);
    expect(od.getByText("No result recorded; closed when the run ended")).toBeTruthy();
    expect(od.queryByText("Done")).toBeNull();
    expect(read.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(read);
    expect(read.getAttribute("aria-expanded")).toBe("true");
    const detail = document.getElementById(read.getAttribute("aria-controls") ?? "");
    expect(detail).not.toBeNull();
    const d = within(detail as HTMLElement);
    expect(d.getByText("Tool call")).toBeTruthy();
    expect(d.getByText("Done")).toBeTruthy();
    expect(d.getByText(/doesn't share this step's inputs or result/)).toBeTruthy();
    // The step id stays behind Technical details.
    expect(d.getByText("Technical details")).toBeTruthy();
    expect(d.getByText("i1")).toBeTruthy();
    // The failed result marks its own call failed.
    const write = within(panel).getByRole("button", { name: /write_file/ });
    fireEvent.click(write);
    const wd = within(document.getElementById(write.getAttribute("aria-controls") ?? "") as HTMLElement);
    expect(wd.getByText("Failed")).toBeTruthy();
    fireEvent.click(read);
    expect(read.getAttribute("aria-expanded")).toBe("false");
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
