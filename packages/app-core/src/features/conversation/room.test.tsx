// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  memoryStorage,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";
import { DEMO_ME } from "./demo-data";
import { ChatRoom } from "./room";

// `agents.list` belongs to the agents lane's demo fixtures; the room only consumes it.
const agentsList: FixtureHandler = () => ({
  agents: [
    { id: "quote", displayName: "Quote Agent" },
    { id: "super", displayName: "Super Agent" },
  ],
});

function setup(path = "/chat/ops-don-hang", handlers: Record<string, FixtureHandler> = { ...demoHandlers, "agents.list": agentsList }) {
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    transport: createFixtureTransport(handlers),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" });
  return render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/chat/:roomId?" element={<ChatRoom />} />
        </Routes>
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("demo room", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders history with widgets and only lets the decider approve", async () => {
    setup();
    await flush(50);
    expect(await screen.findByRole("heading", { name: "# ops-đơn-hàng" })).toBeTruthy();
    const approval = await screen.findByRole("group", { name: /Approval request/ });
    expect(within(approval).getByRole("button", { name: "Approve and send" })).toBeTruthy();
    fireEvent.click(within(approval).getByRole("button", { name: "Approve and send" }));
    expect(within(approval).getByRole("status").textContent).toMatch(/Approved \(demo\)/);
    expect(screen.getByRole("button", { name: /Attach · off in pilot/ }).hasAttribute("disabled")).toBe(true);
  });

  it("sends with Enter, shows the pending state, streams and lands the answer", async () => {
    setup();
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "@Super Agent kiểm tra tồn kho" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("Sending… · will retry if offline")).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe("");
    await flush(3_000);
    expect(screen.getByRole("button", { name: "Stop the answer" })).toBeTruthy();
    await flush(20_000);
    expect(screen.queryByText("Sending… · will retry if offline")).toBeNull();
    // Once in the log, once in the polite live region that announces the finished answer.
    const hits = screen.getAllByText(/Tồn kho hiện tại/);
    expect(hits).toHaveLength(2);
    expect(hits.some((el) => el.getAttribute("aria-live") === "polite" && el.textContent?.startsWith("Super Agent:"))).toBe(true);
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("keeps Shift+Enter as a new line and does not send", async () => {
    setup();
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "dòng 1" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(screen.queryByText("Sending… · will retry if offline")).toBeNull();
  });

  it("opens the room and says so when the agent list does not load", async () => {
    setup("/chat/ops-don-hang", { ...demoHandlers });
    await flush(3_000);
    expect(await screen.findByRole("heading", { name: "# ops-đơn-hàng" })).toBeTruthy();
    expect(screen.getByText("Agents didn't load.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
  });

  it("waits for sample data before deciding a room is missing", async () => {
    setup("/chat/khong-ton-tai");
    // Samples load asynchronously; until then the room must not be reported missing.
    expect(screen.getByText("Loading sample data")).toBeTruthy();
    expect(screen.queryByText("This room isn't available")).toBeNull();
    await flush(50);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
  });
});
