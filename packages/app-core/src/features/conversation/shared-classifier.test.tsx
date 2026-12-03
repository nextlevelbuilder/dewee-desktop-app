// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type FixtureHandler, memoryStorage, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { ChatRoom } from "./room";
import { discardUnsettled } from "./unsettled";

const agentsList: FixtureHandler = () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] });
const sessionsList: FixtureHandler = () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] });

function setup(path: string, handlers: Record<string, FixtureHandler>) {
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport: createFixtureTransport({ "sessions.list": sessionsList, "agents.list": agentsList, ...handlers }),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom /> }], { initialEntries: [path] });
  return render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent;
const fails = (error: () => RpcError) =>
  vi.fn((_params: unknown): unknown => {
    throw error();
  });

describe("conversation reads follow the shared read rule", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("history: asks again once after an unflagged INTERNAL, then offers Try again, which sends one request", async () => {
    const history = fails(() => new RpcError({ code: "INTERNAL", message: "boom" }));
    setup("/chat/s-1", { "chat.history": history });
    await flush(3_000);
    expect(await screen.findByText("Couldn't load messages. Your draft is kept.")).toBeTruthy();
    // The server answered, so the words do not say it didn't.
    expect(screen.queryByText(/didn't answer/)).toBeNull();
    expect(history).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    // Past the automatic retry's backoff (1 s or more): the click's failure is not asked again.
    await flush(3_000);
    expect(history).toHaveBeenCalledTimes(3);
  });

  it("conversation list: asks again once after an unflagged INTERNAL, then offers Try again", async () => {
    const list = fails(() => new RpcError({ code: "INTERNAL", message: "boom" }));
    setup("/chat", { "sessions.list": list });
    await flush(3_000);
    expect(await screen.findByText(/^Couldn't load conversations\./)).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    // Past the automatic retry's backoff (1 s or more): the click's failure is not asked again.
    await flush(3_000);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("history: an expired session the server flags retryable asks the person to sign in, with no retry and no Try again", async () => {
    const history = fails(() => new RpcError({ code: "UNAUTHENTICATED", message: "expired", retryable: true }));
    setup("/chat/s-1", { "chat.history": history });
    await flush(3_000);
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("history: leaves a server wait over 5 s to the person, with no automatic retry and a Try again that counts down", async () => {
    const history = fails(() => new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 9_000 }));
    setup("/chat/s-1", { "chat.history": history });
    await flush(50);
    const button = await screen.findByRole("button", { name: "Try again" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const left = () => Number(/^You can try again in (\d+) s\.$/.exec(reasonOf(button) ?? "")?.[1]);
    const start = left();
    expect(start === 8 || start === 9).toBe(true);
    fireEvent.click(button);
    // One tick a second: each one schedules the next after it renders.
    for (let i = 0; i < 2; i++) await flush(1_000);
    expect(history).toHaveBeenCalledTimes(1);
    // The countdown moves on without a re-render from outside.
    expect(left()).toBeLessThan(start);
    // Once the wait is over, the next request is still the person's to make.
    for (let i = 0; i < 8; i++) await flush(1_000);
    expect(history).toHaveBeenCalledTimes(1);
    const enabled = screen.getByRole("button", { name: "Try again" });
    expect(enabled.getAttribute("aria-disabled")).toBeNull();
    // One click once the wait is over sends exactly one request.
    fireEvent.click(enabled);
    await flush(3_000);
    expect(history).toHaveBeenCalledTimes(2);
  });
});

describe("sending a message is a side effect", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    discardUnsettled();
    vi.useRealTimers();
  });

  it("is sent once on an INTERNAL, reported as not confirmed, and never sent again by itself", async () => {
    const send = fails(() => new RpcError({ code: "INTERNAL", message: "boom" }));
    setup("/chat/s-1", { "chat.history": () => ({ messages: [] }), "chat.send": send });
    await flush(50);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "báo giá" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush(50);
    expect(await screen.findByText("Not confirmed yet · we'll check before sending again")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check and retry" })).toBeTruthy();
    // Well past the read rule's backoff: an effect is never asked again on its own.
    await flush(10_000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
