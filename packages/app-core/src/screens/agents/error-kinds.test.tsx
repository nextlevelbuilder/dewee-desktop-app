// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import { RetryAction } from "../../features/agents/ui";
import { type Runtime, RuntimeProvider } from "../../runtime";
import AgentsScreen from ".";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The agents screen at a deep link, plus a stand-in Login page that shows where it was asked to return. */
function LoginProbe() {
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  return <p>Login page, return to {from ?? "nowhere"}</p>;
}
function AgentsOrLogin() {
  return useLocation().pathname === "/login" ? <LoginProbe /> : <AgentsScreen />;
}
const show = (handlers: Handlers, path = "/agents?view=list#top") => renderScreen(<AgentsOrLogin />, { handlers, path, route: "*" });

const home = () => screen.queryByRole("link", { name: "Back to Home" });
const retry = () => screen.queryByRole("button", { name: "Try again" });

describe("the agents screen explains every kind of failed read", () => {
  it.each([
    ["denied", "PERMISSION_DENIED", "You don't have access to this", "Ask a workspace admin for access."],
    [
      "not-member",
      "TENANT_ACCESS_REVOKED",
      "You're not a member of this workspace",
      "Your access to this workspace was removed. Switch to another workspace, or ask an owner to add you back.",
    ],
    ["not-found", "NOT_FOUND", "Not found", "It may have been removed, or it isn't shared with you."],
    [
      "unsupported",
      "NOT_IMPLEMENTED",
      "Not available on this server",
      "Your Dewee server doesn't offer this yet. Nothing here is simulated.",
    ],
    [
      "invalid",
      "INVALID_REQUEST",
      "Dewee couldn't accept this request",
      "This version of the app asked in a way your server doesn't accept. Updating the app usually fixes this. Nothing was changed.",
    ],
    ["unknown", "INTERNAL", "Couldn't load this", "The server couldn't complete this request. Nothing was changed."],
  ])("%s: a human message and a way back Home, with no retry that cannot help", async (_kind, code, title, body) => {
    show({ "agents.list": rejectWith(code) });
    await screen.findByText(title);
    expect(screen.getByText(body)).toBeTruthy();
    expect(home()).toBeTruthy();
    expect(retry()).toBeNull();
  });

  it("signed-out: one sign-in action that returns to the same path, query and hash", async () => {
    show({ "agents.list": rejectWith("UNAUTHENTICATED") });
    await screen.findByText("Sign in to see this");
    const signIn = screen.getByRole("link", { name: "Sign in" });
    expect(home()).toBeNull();
    fireEvent.click(signIn);
    expect(await screen.findByText("Login page, return to /agents?view=list#top")).toBeTruthy();
  });

  it("signed-out: an ambiguous denial reads as signed out once the transport is signed out", async () => {
    const { transport } = show({ "agents.list": rejectWith("UNAUTHORIZED") });
    vi.spyOn(transport, "state").mockReturnValue("signed-out");
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
  });

  it("denied: UNAUTHORIZED on a live connection is a denial, no longer a generic error", async () => {
    show({ "agents.list": rejectWith("UNAUTHORIZED") });
    expect(await screen.findByText("You don't have access to this")).toBeTruthy();
    expect(retry()).toBeNull();
  });

  it("unknown: FORBIDDEN is not a Gateway code, so it is no longer read as a denial", async () => {
    show({ "agents.list": rejectWith("FORBIDDEN") });
    expect(await screen.findByText("Couldn't load this")).toBeTruthy();
    expect(screen.queryByText("You don't have access to this")).toBeNull();
  });

  it("unsupported: METHOD_NOT_FOUND says the server does not offer it, with no retry", async () => {
    const { request } = show({ "agents.list": rejectWith("METHOD_NOT_FOUND") });
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(retry()).toBeNull();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(1);
  });

  it("unavailable: an unflagged UNAVAILABLE is read again once, then offers a retry", async () => {
    const { request } = show({ "agents.list": rejectWith("UNAVAILABLE") });
    expect(await screen.findByText("Dewee can't answer right now", undefined, { timeout: 4000 })).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(2);
    const before = request.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(request.mock.calls.length).toBeGreaterThan(before);
  });

  it("unavailable: a server that says retrying will not help is explained as not offered", async () => {
    show({ "agents.list": rejectWith("UNAVAILABLE", false) });
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(retry()).toBeNull();
  });

  it("rate-limited: waits out the server's requested delay before the retry works", async () => {
    // Longer than the automatic retry will wait, so the person sees the wait.
    const { request } = show({ "agents.list": rejectWith("RATE_LIMITED", true, 9000) });
    expect(await screen.findByText("Too many requests")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Try again" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toMatch(/You can try again in \d s\./);
    const before = request.mock.calls.length;
    fireEvent.click(button);
    expect(request.mock.calls.length).toBe(before);
  });

  it("rate-limited: a short server wait is used for the automatic retry", async () => {
    let calls = 0;
    const { request } = show({
      "agents.list": () => {
        calls += 1;
        if (calls === 1) throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 50 });
        return { agents: [{ id: "a1", displayName: "Alpha", status: "idle" }] };
      },
    });
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(2);
  });

  it("unknown: a read that got no server answer can be tried again", async () => {
    show({
      "agents.list": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText("The server didn't answer. Your data is safe; try again in a moment.")).toBeTruthy();
  });
});

describe("RetryAction", () => {
  it("counts down the server's wait, then retries on request", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      transport: createFixtureTransport({}),
      capabilities: createCapabilities(DEMO_CAPABILITIES),
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    const error = new RpcError({ code: "RATE_LIMITED", message: "", retryable: true, retryAfterMs: 2000 });
    render(
      <RuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <RetryAction failure={{ kind: "rate-limited", retryable: true, retryAfterMs: 2000 }} error={error} onRetry={onRetry} />
        </MemoryRouter>
      </RuntimeProvider>,
    );
    const button = screen.getByRole("button", { name: "Try again" });
    expect(screen.getByText("You can try again in 2 s.")).toBeTruthy();
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("You can try again in 1 s.")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    const ready = screen.getByRole("button", { name: "Try again" });
    expect(ready.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(ready);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
