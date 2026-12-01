// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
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
      "Your access to this workspace was removed. An owner can add you back; until then, go back Home.",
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
      "Your server didn't accept the way this version of the app asked. Nothing was changed; go back Home to carry on.",
    ],
    // An unknown code the server did not flag. (An unflagged INTERNAL is transient on a read; see below.)
    ["unknown", "ALREADY_EXISTS", "Couldn't load this", "The server couldn't complete this request. Nothing was changed."],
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

  it("signed-out: a denial already on screen turns into sign in when the transport signs out", async () => {
    const { request, setConnection } = show({ "agents.list": rejectWith("UNAUTHORIZED") });
    expect(await screen.findByText("You don't have access to this")).toBeTruthy();
    const before = request.mock.calls.length;
    act(() => setConnection("signed-out"));
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Sign in" })).toHaveLength(1);
    expect(home()).toBeNull();
    // Only the explanation changes; nothing is asked again.
    expect(request.mock.calls.length).toBe(before);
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

  it("rate-limited: a short server wait is used for the automatic retry, never shorter than the default backoff", async () => {
    let calls = 0;
    const { request } = show({
      "agents.list": () => {
        calls += 1;
        if (calls === 1) throw new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 50 });
        return { agents: [{ id: "a1", displayName: "Alpha", status: "idle" }] };
      },
    });
    // The retry waits max(50 ms, the 1 s default), so allow for that.
    expect(await screen.findByText("Alpha", undefined, { timeout: 4000 })).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(2);
  });

  it("unknown: a server-side failure of a read (unflagged INTERNAL) is retried once, then offers Try again", async () => {
    const { request } = show({ "agents.list": rejectWith("INTERNAL") });
    expect(
      await screen.findByText("This didn't work. Nothing was changed; try again in a moment.", undefined, { timeout: 4000 }),
    ).toBeTruthy();
    expect(retry()).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(2);
  });

  it("unknown: an INTERNAL the server flags as not retryable stays final", async () => {
    const { request } = show({ "agents.list": rejectWith("INTERNAL", false) });
    expect(await screen.findByText("The server couldn't complete this request. Nothing was changed.")).toBeTruthy();
    expect(retry()).toBeNull();
    expect(home()).toBeTruthy();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(1);
  });

  it("unknown: a server-flagged retry does not claim the server didn't answer", async () => {
    show({ "agents.list": rejectWith("INTERNAL", true) });
    expect(
      await screen.findByText("This didn't work. Nothing was changed; try again in a moment.", undefined, { timeout: 4000 }),
    ).toBeTruthy();
    expect(screen.queryByText(/didn't answer/)).toBeNull();
    expect(retry()).toBeTruthy();
  });

  it("keeps the notice and the focused Try again in place while a retry runs and after it fails, with no skeleton", async () => {
    let calls = 0;
    let fail: (() => void) | undefined;
    const { request } = show({
      "agents.list": () => {
        calls += 1;
        if (calls <= 2) throw new RpcError({ code: "UNAVAILABLE", message: "busy" });
        return new Promise((_, reject) => {
          fail = () => reject(new RpcError({ code: "UNAVAILABLE", message: "busy" }));
        });
      },
    });
    const button = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(2);
    button.focus();
    fireEvent.click(button);
    // In flight: the same button, focused and inert with its reason; the notice stays and no skeleton replaces it.
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Trying again…");
    expect(screen.getByText("Dewee can't answer right now")).toBeTruthy();
    expect(document.querySelector("[aria-busy=\"true\"]")).toBeNull();
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(3);
    await act(async () => fail?.());
    // Failed again: still the same focused button, ready again, and no automatic retry follows.
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(request.mock.calls.filter(([m]) => m === "agents.list")).toHaveLength(3);
  }, 10_000);

  it("keeps an agent profile's Try again in place while it runs", async () => {
    let calls = 0;
    let fail: (() => void) | undefined;
    renderScreen(<AgentsScreen />, {
      path: "/agents/a1",
      route: "/agents/:agentId",
      handlers: {
        "agents.list": () => ({ agents: [{ id: "a1", displayName: "Alpha", status: "idle" }] }),
        "agent.identity.get": () => {
          calls += 1;
          if (calls <= 2) throw new RpcError({ code: "UNAVAILABLE", message: "busy" });
          return new Promise((_, reject) => {
            fail = () => reject(new RpcError({ code: "UNAVAILABLE", message: "busy" }));
          });
        },
      },
    });
    const button = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
    expect(calls).toBe(2);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(document.querySelector("main [aria-busy=\"true\"]")).toBeNull();
    await act(async () => fail?.());
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    expect(document.activeElement).toBe(button);
  }, 10_000);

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
