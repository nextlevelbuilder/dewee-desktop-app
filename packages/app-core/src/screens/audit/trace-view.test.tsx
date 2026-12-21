// @vitest-environment jsdom
import { DEMO_CAPABILITIES, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import { HELD_RECHECK_MS } from "../../shared/held-read";
import AuditScreen from ".";
import { formatTraceTime } from "./trace";

afterEach(cleanup);

const TRACE = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const LIVE = { ...DEMO_CAPABILITIES, audit: "live" } as const;
const ROUTE = "/audit/:traceId?";

const span = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "tool",
  name: id,
  status: "completed",
  startedAt: "2026-12-12T09:16:02Z",
  durationMs: 120,
  ...extra,
});
const detail = (extra: Record<string, unknown> = {}) => ({
  trace: {
    id: TRACE,
    name: "Quote run",
    status: "cancelled",
    stopReason: "Stopped by the spend cap",
    startedAt: "2026-12-12T09:16:00Z",
    durationMs: 5_000,
    agentId: "agent_quote",
    tokens: { input: 10, output: 20 },
    cost: 0,
    spans: [
      span("run", { type: "agent", name: "quote-agent" }),
      span("tool", { parentId: "run", name: "<b>sheets.read</b>", toolName: "sheets.read", provider: "anthropic", model: "m-1" }),
      span("hook", {
        parentId: "tool",
        type: "hook",
        name: "policy",
        hook: { event: "pre_tool_use", handlerType: "command", scope: "workspace", source: "plugin", decision: "deny" },
      }),
    ],
    ...extra,
  },
});

const show = (handlers: Handlers, path = `/audit/${TRACE}`, capabilities: Record<string, string> = LIVE, demo = false) =>
  renderScreen(<AuditScreen />, { handlers, path, route: ROUTE, capabilities: capabilities as typeof LIVE, demo });

const calls = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === "activity.trace.get");

const refuse = (code: string, relayCode: string) => () => {
  throw new RpcError({ code, message: relayCode, retryable: false, details: { relayCode } });
};
const refuseOnDesktop = (code: string, relayCode: string, status: number) => () => {
  throw new RpcError({ code, message: relayCode, details: { relay_code: relayCode, status } });
};
const noAnswer = () => {
  throw new Error("socket closed");
};
const hang = () => new Promise<never>(() => {});
const busy = () => document.querySelector('[aria-busy="true"]');
const STALE = "Couldn't refresh. This may be out of date.";
const DENIED = /Opening traces is for members who may read workspace traces/;
const GONE = /This trace isn't available/;

describe("a row's trace on the Audit log", () => {
  it("links a row's trace to its view, keeping the result filter, and only for an id it can ask for", async () => {
    const row = (action: string, traceRef?: string) => ({
      at: "2026-12-12T09:16:02Z",
      actors: [],
      action,
      target: { type: "chat" },
      outcome: "denied",
      ...(traceRef ? { traceRef } : {}),
    });
    show(
      { "activity.list": () => ({ rows: [row("email.send", TRACE.toUpperCase()), row("job.run", "tr_8f2a")] }) },
      "/audit?outcome=denied",
    );
    const table = await screen.findByRole("table");
    const links = within(table).getAllByRole("link", { name: /^Open trace/ });
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(`/audit/${TRACE}?outcome=denied`);
    // The accessible name begins with the visible text, so a person who says what they see reaches it.
    const visible = links[0]?.textContent ?? "";
    expect(visible).toBe("Open trace");
    expect(links[0]?.getAttribute("aria-label")).toBe("Open trace: email.send");
    expect(links[0]?.getAttribute("aria-label")?.startsWith(visible)).toBe(true);
    // A reference that is not a trace id stays copyable only.
    expect(within(table).getAllByRole("button", { name: "Copy Trace" })).toHaveLength(2);
  });

  it("shows the run and its steps as the server sent them, as plain text, after one read of the lower-case id", async () => {
    const { request } = show({ "activity.trace.get": () => detail() }, `/audit/${TRACE.toUpperCase()}?outcome=denied`);
    expect(await screen.findByRole("heading", { name: "Quote run" })).toBeTruthy();
    expect(calls(request).map((c) => c[1])).toEqual([{ traceId: TRACE }]);
    expect(screen.getByText("cancelled")).toBeTruthy();
    expect(screen.getByText("Stopped by the spend cap")).toBeTruthy();
    expect(screen.getByText("5 s")).toBeTruthy();
    expect(screen.getByText("10 in · 20 out")).toBeTruthy();
    // A zero cost is an answer, shown without a currency the server does not send.
    expect(within(screen.getByText("Cost (as reported)").parentElement as HTMLElement).getByText("0")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy Agent id" })).toBeTruthy();
    const steps = within(screen.getAllByRole("table")[0] as HTMLElement)
      .getAllByRole("row")
      .slice(1);
    expect(steps.map((r) => r.querySelector("td")?.textContent)).toEqual(["quote-agent", "<b>sheets.read</b>", "policy"]);
    // A step's name is data: shown as text, never as markup.
    expect(document.querySelector("td b")).toBeNull();
    expect(screen.getByText("Model: anthropic / m-1")).toBeTruthy();
    expect(screen.getByText("Tool: sheets.read")).toBeTruthy();
    expect(screen.getByText("Policy hook: pre_tool_use · command · workspace · plugin")).toBeTruthy();
    expect(screen.getByText("Decision: deny")).toBeTruthy();
    const indent = steps.map((r) => (r.querySelector("td") as HTMLElement).style.paddingInlineStart);
    expect(indent).toEqual(["12px", "28px", "44px"]);
    expect(screen.getByRole("link", { name: "Back to the audit log" }).getAttribute("href")).toBe("/audit?outcome=denied");
    // A time names its date and seconds, whatever day the run was.
    const started = formatTraceTime(new Date("2026-12-12T09:16:00Z"), "en");
    expect(started).toMatch(/2026/);
    expect(started).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(within(screen.getByText("Started", { selector: "dt" }).parentElement as HTMLElement).getByText(started)).toBeTruthy();
    const stepStart = formatTraceTime(new Date("2026-12-12T09:16:02Z"), "en");
    expect(steps.map((r) => r.querySelector("td:nth-child(4)")?.textContent)).toEqual([stepStart, stepStart, stepStart]);
    expect(screen.getByText("(3 steps)")).toBeTruthy();
    // The Audit log stays the current settings page while one of its traces is open.
    expect(screen.getByRole("link", { name: "Audit log" }).className).toBe("list-i on");
    expect(screen.getByRole("link", { name: "Account & appearance" }).className).toBe("list-i");
    // What the server did not send reads as not reported.
    expect(within(screen.getByText("Channel").parentElement as HTMLElement).getByText("Not reported by your server")).toBeTruthy();
    expect(within(screen.getByText("Ended").parentElement as HTMLElement).getByText("Not reported by your server")).toBeTruthy();
    // A stop reason not sent has no row at all.
    cleanup();
    show({ "activity.trace.get": () => detail({ stopReason: undefined, endedAt: "2026-12-12T09:16:05Z" }) });
    await screen.findByRole("heading", { name: "Quote run" });
    expect(screen.queryByText("Why it stopped")).toBeNull();
    expect(screen.getByText("5 s")).toBeTruthy();
  });

  it("reads a run still going, with no end and a zero duration, as not finished rather than 0 ms", async () => {
    show({
      "activity.trace.get": () =>
        detail({
          status: "running",
          stopReason: undefined,
          durationMs: 0,
          spans: [span("run", { durationMs: 0 }), span("done", { durationMs: 40 })],
        }),
    });
    await screen.findByRole("heading", { name: "Quote run" });
    expect(within(screen.getByText("Duration", { selector: "dt" }).parentElement as HTMLElement).getByText("Not finished")).toBeTruthy();
    const steps = within(screen.getAllByRole("table")[0] as HTMLElement)
      .getAllByRole("row")
      .slice(1);
    expect(steps.map((r) => r.querySelector("td:nth-child(5)")?.textContent)).toEqual(["Not finished", "40 ms"]);
    expect(screen.queryByText("0 ms")).toBeNull();
    // An ended run's zero is a measured zero.
    cleanup();
    show({
      "activity.trace.get": () => detail({ durationMs: 0, endedAt: "2026-12-12T09:16:00Z", spans: [span("run", { durationMs: 0 })] }),
    });
    await screen.findByRole("heading", { name: "Quote run" });
    expect(screen.getAllByText("0 ms")).toHaveLength(2);
  });

  it("says when a run recorded no steps, and counts one step as one", async () => {
    show({ "activity.trace.get": () => detail({ spans: [] }) });
    expect(await screen.findByText("No steps were recorded for this run.")).toBeTruthy();
    cleanup();
    show({ "activity.trace.get": () => detail({ spans: [span("only")] }) });
    expect(await screen.findByText("(1 step)")).toBeTruthy();
  });

  it.each([
    ["only unreadable steps", detail({ spans: [null, null] })],
    ["another trace than the one asked for", detail({ id: "3c2b1a0f-8e7d-4c6b-9a5f-4e3d2c1b0a9f" })],
    ["no step list", {}],
  ])("calls a reply with %s unreadable", async (_name, answer) => {
    show({ "activity.trace.get": () => answer });
    expect(await screen.findByText(/answered in a format this version of Dewee can't read/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Quote run" })).toBeNull();
  });

  it.each([` ${TRACE}`, `${TRACE}x`, "tr_8f2a", `\uFEFF${TRACE}`, `\u3000${TRACE}`, `${TRACE}\n`])(
    "asks nothing for a route id %j that is not a trace id",
    (raw) => {
      const { request } = show({ "activity.trace.get": () => detail() }, `/audit/${encodeURIComponent(raw)}`);
      // The id reaches the route decoded once, with its stray character intact.
      expect(encodeURIComponent(raw)).not.toContain("%25");
      expect(screen.getByText(GONE)).toBeTruthy();
      expect(calls(request)).toHaveLength(0);
    },
  );

  it.each([
    ["a server that does not report the activity group on", {}, false],
    ["a demo build", DEMO_CAPABILITIES, true],
  ])("asks nothing and explains the log is not available on %s", (_name, capabilities, demo) => {
    const { request } = show({ "activity.trace.get": () => detail() }, `/audit/${TRACE}`, capabilities, demo);
    expect(screen.getByText("Audit log isn't available in this client yet")).toBeTruthy();
    expect(request.mock.calls).toHaveLength(0);
  });

  it.each([
    ["a member the Traces rule does not admit (web)", refuse("PERMISSION_DENIED", "forbidden"), DENIED],
    ["a member the Traces rule does not admit (desktop)", refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403), DENIED],
    ["a sign-in without the activity scope (web)", refuse("PERMISSION_DENIED", "scope_required"), /You don't have access to this/],
    [
      "a sign-in without the activity scope (desktop)",
      refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403),
      /You don't have access to this/,
    ],
    ["a trace that is gone or not this member's (web)", refuse("NOT_FOUND", "not_found"), GONE],
    ["a trace that is gone or not this member's (desktop)", refuseOnDesktop("NOT_FOUND", "not_found", 404), GONE],
    ["the group switched off (web)", refuse("UNAVAILABLE", "client_unavailable"), /Not available on this server/],
    ["the group switched off (desktop)", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /Not available on this server/],
    ["a server without the route", rejectWith("NOT_IMPLEMENTED"), /Not available on this server/],
    [
      "an older server's page, as the web BFF turns it away",
      () => {
        throw new RpcError({ code: "UNAVAILABLE", message: "", retryable: false, details: { relayCode: "client_api_unavailable" } });
      },
      /Not available on this server/,
    ],
    ["an older server's 404 page, as the desktop host hands it over", refuseOnDesktop("NOT_FOUND", "", 404), GONE],
  ])("shows its state, not a retry, for %s", async (_name, handler, notice) => {
    const { request } = show({ "activity.trace.get": handler });
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Quote run" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to the audit log" })).toBeTruthy();
    expect(calls(request)).toHaveLength(1);
  });
});

describe("trace rechecks and withdrawals", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    act(() => onlineManager.setOnline(true));
    vi.useRealTimers();
  });

  function served(first: () => unknown) {
    const state = { answer: first };
    return { state, handler: () => state.answer() };
  }
  const title = () => screen.queryByRole("heading", { name: "Quote run" });

  it("reads the open trace again every minute, keeps it after a passing failure, and takes it off once refused", async () => {
    const trace = served(() => detail());
    const { request } = show({ "activity.trace.get": trace.handler });
    await flush(50);
    expect(calls(request)).toHaveLength(1);
    await flush(HELD_RECHECK_MS / 2);
    expect(calls(request)).toHaveLength(1);
    trace.state.answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(HELD_RECHECK_MS / 2 + 100);
    expect(calls(request)).toHaveLength(2);
    expect(screen.getByText(STALE)).toBeTruthy();
    expect(title()).toBeTruthy();
    // The note does not stop the minute's recheck: access taken away meanwhile is still noticed.
    trace.state.answer = refuseOnDesktop("NOT_FOUND", "not_found", 404);
    await flush(HELD_RECHECK_MS);
    expect(calls(request)).toHaveLength(3);
    expect(screen.getByText(GONE)).toBeTruthy();
    expect(title()).toBeNull();
  });

  it("does not show a withdrawn trace again after a later passing failure, nor ask again on a timer", async () => {
    const trace = served(() => detail());
    const { request } = show({ "activity.trace.get": trace.handler });
    await flush(50);
    trace.state.answer = refuse("PERMISSION_DENIED", "forbidden");
    await flush(HELD_RECHECK_MS);
    expect(screen.getByText(DENIED)).toBeTruthy();
    const asked = calls(request).length;
    await flush(HELD_RECHECK_MS * 2);
    expect(calls(request)).toHaveLength(asked);
    trace.state.answer = noAnswer;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flush(5_000);
    expect(calls(request).length).toBeGreaterThan(asked);
    expect(title()).toBeNull();
    expect(screen.queryByText(STALE)).toBeNull();
  });

  it("waits out a rate limit's longer wait before the next timed read", async () => {
    const trace = served(() => detail());
    const { request } = show({ "activity.trace.get": trace.handler });
    await flush(50);
    trace.state.answer = () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
    };
    await flush(HELD_RECHECK_MS);
    expect(calls(request)).toHaveLength(2);
    expect(screen.getByText(STALE)).toBeTruthy();
    await flush(HELD_RECHECK_MS);
    expect(calls(request)).toHaveLength(2);
    await flush(HELD_RECHECK_MS + 1_000);
    expect(calls(request)).toHaveLength(3);
  });

  it("keeps nothing once the trace closes, so reopening it never repaints it from memory", async () => {
    const trace = served(() => detail());
    const row = {
      at: "2026-12-12T09:16:02Z",
      actors: [],
      action: "email.send",
      target: { type: "chat" },
      outcome: "denied",
      traceRef: TRACE,
    };
    show({ "activity.trace.get": trace.handler, "activity.list": () => ({ rows: [row] }) });
    await flush(50);
    expect(title()).toBeTruthy();
    act(() => screen.getByRole("link", { name: "Back to the audit log" }).click());
    await flush(50);
    trace.state.answer = hang;
    act(() => screen.getByRole("link", { name: "Open trace: email.send" }).click());
    await flush(50);
    expect(busy()).toBeTruthy();
    expect(title()).toBeNull();
  });

  it("shows a loading placeholder first, and offers a retry instead of loading forever when offline", async () => {
    show({ "activity.trace.get": hang });
    await flush(50);
    expect(busy()).toBeTruthy();
    cleanup();
    act(() => onlineManager.setOnline(false));
    show({ "activity.trace.get": noAnswer });
    await flush(5_000);
    expect(busy()).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
