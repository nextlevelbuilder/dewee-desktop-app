// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import { RetryAction } from "./retry-action";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("RetryAction", () => {
  function renderRetry(onRetry: () => void, retryAfterMs: number) {
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      transport: createFixtureTransport({}),
      capabilities: createCapabilities(DEMO_CAPABILITIES),
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    const error = new RpcError({ code: "RATE_LIMITED", message: "", retryable: true, retryAfterMs });
    render(
      <RuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <RetryAction failure={{ kind: "rate-limited", retryable: true, retryAfterMs }} error={error} onRetry={onRetry} />
        </MemoryRouter>
      </RuntimeProvider>,
    );
  }

  it("counts down the server's wait, then retries on request", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    renderRetry(onRetry, 2000);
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

  it("keeps focus on the same button when the wait ends, and says once that it works now", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    renderRetry(onRetry, 1000);
    const button = screen.getByRole("button", { name: "Try again" });
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("");
    button.focus();
    expect(document.activeElement).toBe(button);
    act(() => {
      vi.advanceTimersByTime(1100);
    });
    const ready = screen.getByRole("button", { name: "Try again" });
    expect(ready).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(button.getAttribute("aria-describedby")).toBeNull();
    expect(status.textContent).toBe("You can try again now.");
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("announces nothing when there was no wait", () => {
    renderRetry(vi.fn(), 0);
    expect(screen.getByRole("button", { name: "Try again" }).getAttribute("aria-disabled")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("stays in place and inert while a retry is in flight, with its reason", () => {
    const onRetry = vi.fn();
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      transport: createFixtureTransport({}),
      capabilities: createCapabilities(DEMO_CAPABILITIES),
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    const error = new RpcError({ code: "UNAVAILABLE", message: "" });
    const view = (busy: boolean) => (
      <RuntimeProvider runtime={runtime}>
        <RetryAction failure={{ kind: "unavailable", retryable: true }} error={error} onRetry={onRetry} busy={busy} />
      </RuntimeProvider>
    );
    const { rerender } = render(view(false));
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    rerender(view(true));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Trying again…");
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
    rerender(view(false));
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
