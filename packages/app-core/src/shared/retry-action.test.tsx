// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  memoryStorage,
  type RequestOptions,
  RpcError,
} from "@dewee/core";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../runtime";
import { readRequest } from "./read-retry";
import { RetryAction, useRetryInPlace } from "./retry-action";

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

/** Each read waits until the test settles it, so a retry can be held in flight. */
function controlledReads() {
  const calls: { ws: string; resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const read = (ws: string) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ ws, resolve, reject });
    });
  return { calls, read };
}

/** One workspace's read, with its failure held in place by `useRetryInPlace`. */
function Probe({ ws, read }: { ws: string; read: (ws: string) => Promise<string> }) {
  const queryKey = [ws, "list"];
  const q = useQuery({ queryKey, queryFn: () => read(ws), retry: false });
  const shown = useRetryInPlace({
    queryKey,
    error: q.error,
    isError: q.isError,
    isFetching: q.isFetching,
    errorUpdateCount: q.errorUpdateCount,
    refetch: q.refetch,
  });
  const message = shown.error instanceof Error ? shown.error.message : "";
  return (
    <>
      <output data-testid="shown">{`failed=${shown.failed} busy=${shown.busy} error=${message}`}</output>
      <button type="button" onClick={shown.retry}>
        retry
      </button>
    </>
  );
}

describe("useRetryInPlace", () => {
  function renderProbe(ws: string, read: (ws: string) => Promise<string>) {
    const client = new QueryClient();
    const view = (w: string) => (
      <QueryClientProvider client={client}>
        <Probe ws={w} read={read} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(ws));
    return { client, switchTo: (w: string) => rerender(view(w)) };
  }

  const shown = () => screen.getByTestId("shown").textContent;
  const expectShown = (text: string) => waitFor(() => expect(shown()).toBe(text));

  /** Waits for the `n`th read to be sent, then settles it. */
  async function answer(calls: ReturnType<typeof controlledReads>["calls"], n: number, settle: (c: (typeof calls)[number]) => void) {
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(n));
    const call = calls[n - 1];
    if (!call) throw new Error(`read ${n} was not sent`);
    await act(async () => settle(call));
  }

  it("drops a retry still in flight when the workspace changes, and explains the new workspace's failure", async () => {
    const { calls, read } = controlledReads();
    const { switchTo } = renderProbe("ws-a", read);
    await answer(calls, 1, (c) => c.reject(new Error("a failed")));
    await expectShown("failed=true busy=false error=a failed");
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=a failed");
    await waitFor(() => expect(calls).toHaveLength(2));

    // The retry for ws-a never answers; the person switches to ws-b, whose first read fails.
    switchTo("ws-b");
    await answer(calls, 3, (c) => c.reject(new Error("b failed")));
    expect(calls[2]?.ws).toBe("ws-b");
    await expectShown("failed=true busy=false error=b failed");

    // A new Try again in ws-b settles on its own answer as usual.
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=b failed");
    await answer(calls, 4, (c) => c.resolve("ok"));
    await expectShown("failed=false busy=false error=");
  });

  it("keeps explaining the held failure when Try again is asked again while a retry is in flight", async () => {
    const { calls, read } = controlledReads();
    renderProbe("ws-a", read);
    await answer(calls, 1, (c) => c.reject(new Error("a failed")));
    await expectShown("failed=true busy=false error=a failed");
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=a failed");
    // The pending query has no error of its own; the notice still explains the one it showed.
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=a failed");
    await answer(calls, 2, (c) => c.resolve("ok"));
    await expectShown("failed=false busy=false error=");
  });

  it("drops a retry when switching back to a workspace whose failure count equals the held one", async () => {
    const { calls, read } = controlledReads();
    // ws-b fails once, then the person switches to ws-a, which also fails once.
    const { switchTo } = renderProbe("ws-b", read);
    await answer(calls, 1, (c) => c.reject(new Error("b failed")));
    await expectShown("failed=true busy=false error=b failed");
    switchTo("ws-a");
    await answer(calls, 2, (c) => c.reject(new Error("a failed")));
    expect(calls[1]?.ws).toBe("ws-a");
    await expectShown("failed=true busy=false error=a failed");

    // Try again in ws-a holds its failure (count 1) while the retry is in flight.
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=a failed");
    await waitFor(() => expect(calls).toHaveLength(3));

    // Back to ws-b, whose cached failure count is also 1. Its read is asked again and held
    // unanswered: only the key tells the held retry apart, so ws-a's error must not stay.
    switchTo("ws-b");
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]?.ws).toBe("ws-b");
    await expectShown("failed=false busy=false error=");
    await answer(calls, 4, (c) => c.reject(new Error("b failed again")));
    await expectShown("failed=true busy=false error=b failed again");
  });

  it("drops a retry in flight when the workspace changes and the new workspace loads", async () => {
    const { calls, read } = controlledReads();
    const { switchTo } = renderProbe("ws-a", read);
    await answer(calls, 1, (c) => c.reject(new Error("a failed")));
    await expectShown("failed=true busy=false error=a failed");
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await expectShown("failed=true busy=true error=a failed");
    switchTo("ws-b");
    await expectShown("failed=false busy=false error=");
    await answer(calls, 3, (c) => c.resolve("ok"));
    await expectShown("failed=false busy=false error=");
  });
});

/** A read that hands its request options over, as every read hook does (`readRequest`). */
function OptionsProbe({ read }: { read: (options: RequestOptions) => Promise<string> }) {
  const queryKey = ["options", "list"];
  const q = useQuery({ queryKey, queryFn: (ctx) => read(readRequest(ctx)), retry: false });
  const shown = useRetryInPlace({ ...q, queryKey });
  return (
    <>
      <output data-testid="shown">{`failed=${shown.failed} busy=${shown.busy}`}</output>
      <button type="button" onClick={shown.retry}>
        retry
      </button>
    </>
  );
}

describe("a Try again's request", () => {
  function renderOptions() {
    const asked: { options: RequestOptions; settle: { resolve: (v: string) => void; reject: (e: Error) => void } }[] = [];
    const read = (options: RequestOptions) =>
      new Promise<string>((resolve, reject) => {
        asked.push({ options, settle: { resolve, reject } });
      });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <OptionsProbe read={read} />
      </QueryClientProvider>,
    );
    return { asked, client };
  }
  const shown = () => screen.getByTestId("shown").textContent;

  it("asks for a fresh answer when a person presses it, and never on an automatic refetch", async () => {
    const { asked, client } = renderOptions();
    await waitFor(() => expect(asked).toHaveLength(1));
    await act(async () => asked[0]?.settle.reject(new Error("failed")));
    await waitFor(() => expect(shown()).toBe("failed=true busy=false"));
    expect(asked[0]?.options.fresh).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]?.options.fresh).toBe(true);
    await act(async () => asked[1]?.settle.reject(new Error("failed again")));
    // A refetch nobody pressed for (a remount, a focus or reconnect refetch) uses the cache as before.
    void client.refetchQueries();
    await waitFor(() => expect(asked).toHaveLength(3));
    expect(asked[2]?.options.fresh).toBeUndefined();
  });

  it("cancels the request of a fetch that a newer one replaces, so requests never pile up", async () => {
    const { asked, client } = renderOptions();
    await waitFor(() => expect(asked).toHaveLength(1));
    await act(async () => asked[0]?.settle.resolve("loaded"));
    // A refresh that never answers, replaced by the next one.
    void client.refetchQueries();
    await waitFor(() => expect(asked).toHaveLength(2));
    void client.refetchQueries();
    await waitFor(() => expect(asked).toHaveLength(3));
    expect(asked[1]?.options.signal?.aborted).toBe(true);
    expect(asked[2]?.options.signal?.aborted).toBe(false);
  });

  it("is ready again when its fetch is cancelled back to the failure it started from", async () => {
    const { asked, client } = renderOptions();
    await waitFor(() => expect(asked).toHaveLength(1));
    await act(async () => asked[0]?.settle.reject(new Error("failed")));
    await waitFor(() => expect(shown()).toBe("failed=true busy=false"));
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(shown()).toBe("failed=true busy=true"));
    // Nothing answers; the fetch is cancelled (a sign-out or workspace switch cancels every query).
    await act(async () => client.cancelQueries());
    await waitFor(() => expect(shown()).toBe("failed=true busy=false"));
    expect(asked[1]?.options.signal?.aborted).toBe(true);
  });
});
