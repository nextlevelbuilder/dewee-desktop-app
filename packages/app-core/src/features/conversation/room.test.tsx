// @vitest-environment jsdom
import {
  ClientError,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  memoryStorage,
  NoAnswerError,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";
import { DEMO_ME } from "./demo-data";
import { ChatRoom } from "./room";
import { discardUnsettled } from "./unsettled";

// `agents.list` belongs to the agents lane's demo fixtures; the room only consumes it.
const agentsList: FixtureHandler = () => ({
  agents: [
    { id: "quote", displayName: "Quote Agent" },
    { id: "super", displayName: "Super Agent" },
  ],
});

/** Methods requested in the current test, in order. */
let calls: string[] = [];

function recorded(handlers: Record<string, FixtureHandler>): Record<string, FixtureHandler> {
  calls = [];
  return Object.fromEntries(
    Object.entries(handlers).map(([method, handler]) => [
      method,
      ((params, emit) => {
        calls.push(method);
        return handler(params, emit);
      }) satisfies FixtureHandler,
    ]),
  );
}

function setup(path = "/chat/ops-don-hang", handlers: Record<string, FixtureHandler> = { ...demoHandlers, "agents.list": agentsList }) {
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    transport: createFixtureTransport(recorded(handlers)),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" });
  return renderRoom(runtime, path);
}

/** The room in a data router, as the app uses it (leaving is guarded with `useBlocker`). */
function renderRoom(runtime: Runtime, path: string) {
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom /> }], { initialEntries: [path] });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("demo room", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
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
    // Off controls stay focusable so keyboard and screen-reader users can reach the reason.
    const attach = screen.getByRole("button", { name: /Attach · off in pilot/ });
    expect(attach.hasAttribute("disabled")).toBe(false);
    expect(attach.getAttribute("aria-disabled")).toBe("true");
    expect(attach.getAttribute("title")).toMatch(/turned off for this pilot/);
    attach.focus();
    expect(document.activeElement).toBe(attach);
    const before = calls.length;
    fireEvent.click(attach);
    fireEvent.keyDown(attach, { key: "Enter" });
    await flush(500);
    expect(calls.slice(before)).toEqual([]);
    expect(screen.getByRole("heading", { name: "# ops-đơn-hàng" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("finds a word of the conversation from the header, and Esc closes only the find bar", async () => {
    setup();
    await flush(50);
    fireEvent.click(await screen.findByRole("button", { name: "Find in this conversation" }));
    const box = screen.getByRole("textbox", { name: "Find in this conversation" });
    fireEvent.change(box, { target: { value: "bao gia" } });
    expect(document.querySelector(".cv-find-count")?.textContent).toMatch(/^\d+ of \d+$/);
    expect(document.querySelector('li.msg[aria-current="true"]')?.textContent).toMatch(/báo giá/i);
    // Handled: a panel beside the conversation leaves an Esc that is prevented alone.
    expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(false);
    expect(document.querySelector(".cv-find")).toBeNull();
  });

  it("never carries a draft into another workspace", async () => {
    setup();
    await flush(50);
    const box = (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "giá nhập riêng" } });
    act(() => useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws-other", name: "Other" }));
    await flush(50);
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("");
    act(() => useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" }));
    await flush(50);
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("");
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

  it("does not send with the Enter that confirms a composition in WebKit", async () => {
    setup();
    await flush(50);
    const box = (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "xin chào" } });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(box.value).toBe("xin chào");
    expect(screen.queryByText("Sending… · will retry if offline")).toBeNull();
  });

  it("keeps Shift+Enter as a new line and does not send", async () => {
    setup();
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "dòng 1" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(screen.queryByText("Sending… · will retry if offline")).toBeNull();
  });

  it("opens the room and says so when the agent list does not load, offering a retry only when it can help", async () => {
    // No `agents.list` handler: the server refuses the method, so retrying would not help.
    setup("/chat/ops-don-hang", { ...demoHandlers });
    await flush(3_000);
    expect(await screen.findByRole("heading", { name: "# ops-đơn-hàng" })).toBeTruthy();
    expect(screen.getByText(/^Agents didn't load\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
    cleanup();

    // A transient failure keeps the retry.
    setup("/chat/ops-don-hang", {
      ...demoHandlers,
      "agents.list": () => {
        throw new Error("socket closed");
      },
    });
    await flush(3_000);
    expect(await screen.findByText("Agents didn't load. Dewee didn't answer. Check your connection, then try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("shows an unreadable-history notice instead of an empty conversation", async () => {
    setup("/chat/ops-don-hang", { ...demoHandlers, "agents.list": agentsList, "chat.history": () => ({ data: [] }) });
    await flush(50);
    expect(await screen.findByText("This conversation can't be shown")).toBeTruthy();
    expect(screen.queryByText("No messages yet")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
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

function setupLive(path: string, handlers: Record<string, FixtureHandler>, locale: "en" | "vi" = "en") {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport(handlers),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  return renderRoom(runtime, path);
}

const liveSessions: FixtureHandler = () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] });

describe("live conversations", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("opens a session from sessions.list with its own history and no sample data", async () => {
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => ({ messages: [{ role: "user", content: "Gửi báo giá", timestamp: 1_700_000_000_000 }] }),
    });
    await flush(50);
    expect(await screen.findByRole("heading", { name: "Supplier quotes" })).toBeTruthy();
    expect(await screen.findByText("Gửi báo giá")).toBeTruthy();
    expect(screen.queryByText("Loading sample data")).toBeNull();
    // Live conversations address only their own agent: no @mention chip.
    expect(screen.queryByRole("button", { name: "@ Agent" })).toBeNull();
    // The directory can still complete a name as text, without dispatching a command.
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    const previous = [...calls];
    fireEvent.change(field, { target: { value: "@su" } });
    fireEvent.click(screen.getByRole("option", { name: "@Super Agent" }));
    expect(field.value).toBe("@Super Agent ");
    expect(calls).toEqual(previous);
  });

  it("offers a retry when the conversation list fails for a transient reason", async () => {
    let calls = 0;
    setupLive("/chat", {
      "sessions.list": () => {
        calls += 1;
        throw new Error("socket closed");
      },
      "agents.list": agentsList,
    });
    await flush(3_000);
    expect(
      await screen.findByText("Couldn't load conversations. Dewee didn't answer. Check your connection, then try again."),
    ).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Try again" });
    const before = calls;
    fireEvent.click(retry);
    await flush(50);
    expect(calls).toBeGreaterThan(before);
  });

  it("says a conversation is unavailable when the session is not in the list", async () => {
    setupLive("/chat/gone", { "sessions.list": liveSessions, "agents.list": agentsList });
    await flush(50);
    expect(await screen.findByText("This room isn't available")).toBeTruthy();
  });

  it("explains denied history without offering a retry", async () => {
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => {
        throw new RpcError({ code: "PERMISSION_DENIED", message: "no access" });
      },
    });
    await flush(50);
    expect(await screen.findByText("You don't have access to this conversation")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("waits as long as a rate limit asked before a refused message can be sent again, and shows the wait", async () => {
    const send = vi.fn((_params: unknown) => {
      if (send.mock.calls.length === 1)
        throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 5_000 });
      return { runId: "r2" };
    });
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => ({ messages: [] }),
      "chat.send": send,
    });
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "báo giá" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush(50);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(retry.getAttribute("aria-describedby") ?? "")?.textContent).toBe("You can try again in 5 s.");
    fireEvent.click(retry);
    await flush(50);
    expect(send).toHaveBeenCalledTimes(1);
    await flush(5_000);
    expect(screen.getByRole("button", { name: "Retry" }).getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await flush(50);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("asks a signed-out person to sign in again for history, without a Try again", async () => {
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => {
        throw new RpcError({ code: "IDENTITY_REQUIRED", message: "sign in" });
      },
    });
    await flush(50);
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says history is out of reach for someone removed from the workspace, without a Try again", async () => {
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => {
        throw new RpcError({ code: "TENANT_ACCESS_REVOKED", message: "removed" });
      },
    });
    await flush(50);
    expect(await screen.findByText("You're not a member of this workspace")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The notice says "go back Home", so it offers that.
    expect(screen.getByRole("link", { name: "Back to Home" }).getAttribute("href")).toBe("/");
  });

  it("offers Home when the conversation list is out of reach for someone removed from the workspace", async () => {
    setupLive("/chat", {
      "sessions.list": () => {
        throw new RpcError({ code: "TENANT_ACCESS_REVOKED", message: "removed" });
      },
      "agents.list": agentsList,
    });
    await flush(50);
    expect(await screen.findByText(/^Your access to this workspace was removed\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Home" }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says in the person's language that no answer came, never the client's English text", async () => {
    // The error the read deadline throws (`withAppStatus`).
    const noAnswer = () => {
      throw new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee didn't answer in time." });
    };
    setupLive("/chat/s-1", { "sessions.list": noAnswer, "agents.list": noAnswer, "chat.history": noAnswer }, "vi");
    await flush(3_000);
    expect(
      await screen.findByText("Chưa tải được danh sách trò chuyện. Dewee chưa phản hồi. Hãy kiểm tra kết nối rồi thử lại."),
    ).toBeTruthy();
    expect(screen.getByText("Chưa tải được danh sách agent. Dewee chưa phản hồi. Hãy kiểm tra kết nối rồi thử lại.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("didn't answer in time");
  });

  it("explains in Vietnamese why a list did not load when this client wrote the reason, never in its English", async () => {
    // What the web relay throws while no workspace is open for this member yet.
    const noWorkspace = () => {
      throw new ClientError("no-workspace", { code: "NOT_FOUND", message: "No workspace is open.", retryable: true });
    };
    setupLive("/chat/s-1", { "sessions.list": noWorkspace, "agents.list": noWorkspace, "chat.history": () => ({ messages: [] }) }, "vi");
    await flush(3_000);
    expect(await screen.findByText("Chưa tải được danh sách trò chuyện. Chưa có không gian làm việc nào được mở.")).toBeTruthy();
    expect(screen.getByText("Chưa tải được danh sách agent. Chưa có không gian làm việc nào được mở.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("No workspace is open");
  });

  it("explains in Vietnamese a history this client refused, never in its English", async () => {
    setupLive(
      "/chat/s-1",
      {
        "sessions.list": liveSessions,
        "agents.list": agentsList,
        "chat.history": () => {
          throw new ClientError("account-changed", {
            code: "ACCOUNT_CHANGED",
            message: "This page is signed in as another account. Reload the page.",
            retryable: false,
          });
        },
      },
      "vi",
    );
    await flush(50);
    expect(await screen.findByText("Trang này đang đăng nhập bằng tài khoản khác. Hãy tải lại trang.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("signed in as another account");
  });

  it("keeps Check and retry waiting as long as an unflagged rate limit asked, then checks history before sending", async () => {
    // The web relay's rate limit: a wait, and no retryable flag, so the outcome is unknown.
    const send = vi.fn((_params: unknown) => {
      if (send.mock.calls.length === 1) throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryAfterMs: 5_000 });
      return { runId: "r2" };
    });
    const history = vi.fn(() => ({ messages: [] }));
    setupLive("/chat/s-1", { "sessions.list": liveSessions, "agents.list": agentsList, "chat.history": history, "chat.send": send });
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "báo giá" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush(50);
    const check = await screen.findByRole("button", { name: "Check and retry" });
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(check.getAttribute("aria-describedby") ?? "")?.textContent).toBe("You can try again in 5 s.");
    const reads = history.mock.calls.length;
    fireEvent.click(check);
    await flush(50);
    expect(history).toHaveBeenCalledTimes(reads);
    expect(send).toHaveBeenCalledTimes(1);
    await flush(5_000);
    expect(screen.getByRole("button", { name: "Check and retry" }).getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check and retry" }));
    await flush(50);
    expect(history.mock.calls.length).toBeGreaterThan(reads);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("says no answer came under a history that did not load", async () => {
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => {
        throw new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee didn't answer in time." });
      },
    });
    await flush(3_000);
    expect(await screen.findByText("Couldn't load messages. Your draft is kept.")).toBeTruthy();
    expect(screen.getByText("Dewee didn't answer. Check your connection, then try again.")).toBeTruthy();
    expect(screen.queryByText(/didn't answer in time/)).toBeNull();
  });

  it("keeps the history notice and its Try again in place, busy, until the retry answers", async () => {
    let answer: ((v: unknown) => void) | null = null;
    let hang = false;
    setupLive("/chat/s-1", {
      "sessions.list": liveSessions,
      "agents.list": agentsList,
      "chat.history": () => {
        if (!hang) throw new Error("socket closed");
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    await flush(3_000);
    expect(await screen.findByText("Couldn't load messages. Your draft is kept.")).toBeTruthy();
    hang = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(answer).not.toBeNull();
    expect(screen.getByText("Couldn't load messages. Your draft is kept.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Trying again…")).toBeTruthy();
    await act(async () => answer?.({ messages: [{ role: "user", content: "Gửi báo giá", timestamp: 1_700_000_000_000 }] }));
    await flush(50);
    expect(await screen.findByText("Gửi báo giá")).toBeTruthy();
    expect(screen.queryByText("Couldn't load messages. Your draft is kept.")).toBeNull();
  });

  it("keeps the conversation list's Try again in place, busy, until the retry answers", async () => {
    let answer: ((v: unknown) => void) | null = null;
    let hang = false;
    setupLive("/chat", {
      "sessions.list": () => {
        if (!hang) throw new Error("socket closed");
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
      "agents.list": agentsList,
    });
    await flush(3_000);
    expect(
      await screen.findByText("Couldn't load conversations. Dewee didn't answer. Check your connection, then try again."),
    ).toBeTruthy();
    hang = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(answer).not.toBeNull();
    expect(screen.getByText("Couldn't load conversations. Dewee didn't answer. Check your connection, then try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" }).getAttribute("aria-disabled")).toBe("true");
    await act(async () => answer?.({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] }));
    await flush(50);
    expect((await screen.findAllByText("Supplier quotes")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Couldn't load conversations\./)).toBeNull();
  });

  it("asks a signed-out person to sign in again when the conversation list is refused, without a Try again", async () => {
    setupLive("/chat", {
      "sessions.list": () => {
        throw new RpcError({ code: "IDENTITY_REQUIRED", message: "sign in" });
      },
      "agents.list": agentsList,
    });
    await flush(50);
    expect(await screen.findByText("This page shows your workspace data after you sign in with Dewee.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/login");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
