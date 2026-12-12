// @vitest-environment jsdom
import { DEMO_CAPABILITIES, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import { HELD_RECHECK_MS } from "../../shared/held-read";
import AuditScreen from ".";

afterEach(cleanup);

const TRACE = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const LIVE = { ...DEMO_CAPABILITIES, audit: "live" } as const;
const row = (action: string, extra: Record<string, unknown> = {}) => ({
  at: "2026-12-12T09:16:02Z",
  actors: [{ kind: "agent", id: "agent_1", name: "Quote Agent" }],
  action,
  target: { type: "chat", id: "agent:quote:main" },
  outcome: "succeeded",
  traceRef: TRACE,
  ...extra,
});

const show = (handlers: Handlers, path = "/audit") =>
  renderScreen(<AuditScreen />, { handlers, path, route: "/audit", capabilities: LIVE });

const calls = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === "activity.list");
const actions = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((r) => r.querySelector("td:nth-child(3) .mono")?.textContent);

/** A refusal as the web host hands it over (`relayCode`) or as the desktop host does (`relay_code`, `status`). */
const refuse = (code: string, relayCode: string) => () => {
  throw new RpcError({ code, message: relayCode, retryable: false, details: { relayCode } });
};
const refuseOnDesktop = (code: string, relayCode: string, status: number) => () => {
  throw new RpcError({ code, message: relayCode, details: { relay_code: relayCode, status } });
};
/** A read nobody answered (a lost connection): passing, so it never withdraws what was read. */
const noAnswer = () => {
  throw new Error("socket closed");
};
const hang = () => new Promise<never>(() => {});
const busy = () => document.querySelector('[aria-busy="true"]');
const STALE = "Couldn't refresh. This may be out of date.";
const DENIED = /A workspace owner or admin can give you access/;

describe("the Audit log on a server that serves the activity feed", () => {
  it("lists the feed's rows with their outcome, ids behind copy controls, export off and no sample data", async () => {
    const { request } = show({
      "activity.list": () => ({
        rows: [
          row("email.send"),
          row("room.read.denied", {
            outcome: "denied",
            actors: [{ kind: "user", id: "u_9" }],
            target: { type: "room" },
            traceRef: undefined,
          }),
          row("job.run", { outcome: "unknown", actors: [] }),
        ],
      }),
    });
    const table = await screen.findByRole("table");
    expect(actions()).toEqual(["email.send", "room.read.denied", "job.run"]);
    expect(within(table).getByText("Quote Agent")).toBeTruthy();
    expect(within(table).getByText("succeeded")).toBeTruthy();
    expect(within(table).getByText("denied")).toBeTruthy();
    expect(within(table).getByText("unknown outcome")).toBeTruthy();
    // A person without a name: the kind, with the id behind its copy control only.
    expect(within(table).getByText("A person")).toBeTruthy();
    expect(within(table).getByRole("button", { name: "Copy Actor id" })).toBeTruthy();
    expect(within(table).getByText("Not recorded")).toBeTruthy();
    expect(within(table).getAllByRole("button", { name: "Copy Trace" })).toHaveLength(2);
    expect(within(table).getByText("none")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(screen.queryByText("Quote Agent · office laptop")).toBeNull();
    const exportButton = screen.getByRole("button", { name: "Export CSV" });
    expect(exportButton.getAttribute("aria-disabled")).toBe("true");
    expect(calls(request).map((c) => c[1])).toEqual([{}]);
  });

  it("asks for the result filter kept in the address, and reads again when another is chosen", async () => {
    const { request } = show({ "activity.list": () => ({ rows: [row("a", { outcome: "denied" })] }) }, "/audit?outcome=denied");
    await screen.findByRole("table");
    expect(screen.getByRole("button", { name: "Denied" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Unknown outcome" }));
    await screen.findByRole("table");
    await vi.waitFor(() => expect(calls(request).map((c) => c[1])).toEqual([{ outcome: "denied" }, { outcome: "unknown" }]));
  });

  it("says when there is no activity, and when a filter matches none", async () => {
    show({ "activity.list": () => ({ rows: [] }) });
    expect(await screen.findByText("No activity yet")).toBeTruthy();
    cleanup();
    show({ "activity.list": () => ({ rows: [] }) }, "/audit?outcome=failed");
    expect(await screen.findByText(/No activity with this result/)).toBeTruthy();
  });

  it.each([
    ["every row", "/audit", "Nothing in the newest activity yet. Show more to look further back."],
    ["a result filter", "/audit?outcome=denied", "Nothing with this result in the newest activity. Show more to look further back."],
  ])("does not call the feed empty under %s while the server offers older pages", async (_name, path, line) => {
    const { request } = show(
      {
        "activity.list": (params) =>
          (params as { cursor?: string }).cursor ? { rows: [row("older", { outcome: "denied" })] } : { rows: [], nextCursor: "c2" },
      },
      path,
    );
    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByText("No activity yet")).toBeNull();
    expect(screen.queryByText(/No activity with this result/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await vi.waitFor(() => expect(actions()).toEqual(["older"]));
    expect(calls(request)).toHaveLength(2);
  });

  it("does not call the feed empty when part of it could not be read", async () => {
    show({ "activity.list": () => ({ rows: [], unavailableSources: ["audit"] }) });
    expect(await screen.findByText(/Part of the activity couldn't be read/)).toBeTruthy();
    expect(screen.getByText("Nothing to show from the logs that could be read")).toBeTruthy();
    expect(screen.queryByText("No activity yet")).toBeNull();
  });

  it("shows a row with no action or target type as not recorded, and a malformed reply as unreadable", async () => {
    show({ "activity.list": () => ({ rows: [row("", { target: { type: "" } })] }) });
    const table = await screen.findByRole("table");
    expect(within(table).getByText("No action recorded")).toBeTruthy();
    expect(within(table).getByText("no target recorded")).toBeTruthy();
    cleanup();
    show({ "activity.list": () => ({ rows: [null, null] }) });
    expect(await screen.findByText(/answered in a format this version of Dewee can't read/)).toBeTruthy();
    expect(screen.queryByText("No activity yet")).toBeNull();
  });

  it("keeps a row's copy control with its row when a recheck adds rows on top", async () => {
    const feed = { rows: [row("email.send")] as unknown[] };
    show({ "activity.list": () => ({ rows: feed.rows }) });
    const copy = await screen.findByRole("button", { name: "Copy Trace" });
    copy.focus();
    feed.rows = [row("newer", { traceRef: undefined }), ...feed.rows];
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await vi.waitFor(() => expect(actions()).toEqual(["newer", "email.send"]));
    // The same element, still focused: React kept the row rather than moving it to another event.
    expect(screen.getByRole("button", { name: "Copy Trace" })).toBe(copy);
    expect(document.activeElement).toBe(copy);
  });

  it("says which log could not be read when the server reads only part of the feed", async () => {
    show({ "activity.list": () => ({ rows: [row("a")], unavailableSources: ["runtime"] }) });
    expect(await screen.findByText(/Part of the activity couldn't be read \(agent runtime activity\)/)).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("reads further pages under the server's cursor, dropping a row a later page repeats but keeping alike rows of one page", async () => {
    const { request } = show({
      "activity.list": (params) =>
        (params as { cursor?: string }).cursor === "c2"
          ? { rows: [row("b"), row("c")] }
          : { rows: [row("a"), row("a"), row("b")], nextCursor: "c2" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await vi.waitFor(() => expect(actions()).toEqual(["a", "a", "b", "c"]));
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(calls(request).map((c) => c[1])).toEqual([{}, { cursor: "c2" }]);
  });

  it("drops every row read before when a further page is refused", async () => {
    show({
      "activity.list": (params) => {
        if ((params as { cursor?: string }).cursor) refuse("PERMISSION_DENIED", "forbidden")();
        return { rows: [row("a")], nextCursor: "c2" };
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText(DENIED)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it.each([
    ["a member without the activity permission (web)", refuse("PERMISSION_DENIED", "forbidden"), DENIED],
    ["a member without the activity permission (desktop)", refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403), DENIED],
    ["a sign-in without the activity scope (web)", refuse("PERMISSION_DENIED", "scope_required"), /You don't have access to this/],
    [
      "a sign-in without the activity scope (desktop)",
      refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403),
      /You don't have access to this/,
    ],
    ["the group switched off (web)", refuse("UNAVAILABLE", "client_unavailable"), /Not available on this server/],
    ["the group switched off (desktop)", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /Not available on this server/],
    ["a server without the route", rejectWith("NOT_IMPLEMENTED"), /Not available on this server/],
  ])("shows an unavailable state, not a retry, for %s", async (_name, handler, notice) => {
    const { request } = show({ "activity.list": handler });
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(calls(request)).toHaveLength(1);
  });

  it("explains that the log is not available while the server does not report the activity group on", () => {
    const { request } = renderScreen(<AuditScreen />, { handlers: {}, path: "/audit", route: "/audit", capabilities: {} });
    expect(screen.getByText("Audit log isn't available in this client yet")).toBeTruthy();
    expect(calls(request)).toHaveLength(0);
  });
});

describe("Audit log rechecks and withdrawals", () => {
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

  function refocus() {
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
  }

  it("reads the open feed again every minute, keeps it after a passing failure, and takes it off once refused", async () => {
    const feed = served(() => ({ rows: [row("email.send")] }));
    const { request } = show({ "activity.list": feed.handler });
    await flush(50);
    expect(calls(request)).toHaveLength(1);
    await flush(HELD_RECHECK_MS / 2);
    expect(calls(request)).toHaveLength(1);
    feed.state.answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(HELD_RECHECK_MS / 2 + 100);
    expect(calls(request)).toHaveLength(2);
    expect(screen.getByText(STALE)).toBeTruthy();
    expect(actions()).toEqual(["email.send"]);
    // The note does not stop the minute's recheck: access taken away meanwhile is still noticed.
    feed.state.answer = refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403);
    await flush(HELD_RECHECK_MS);
    expect(calls(request)).toHaveLength(3);
    expect(screen.getByText(DENIED)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("does not show withdrawn rows again after a later passing failure, nor ask again on a timer", async () => {
    const feed = served(() => ({ rows: [row("email.send")] }));
    const { request } = show({ "activity.list": feed.handler });
    await flush(50);
    feed.state.answer = refuse("UNAVAILABLE", "client_unavailable");
    await flush(HELD_RECHECK_MS);
    expect(screen.getByText(/Not available on this server/)).toBeTruthy();
    const asked = calls(request).length;
    await flush(HELD_RECHECK_MS * 2);
    expect(calls(request)).toHaveLength(asked);
    feed.state.answer = noAnswer;
    refocus();
    await flush(5_000);
    expect(calls(request).length).toBeGreaterThan(asked);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(STALE)).toBeNull();
  });

  it("waits out a rate limit's longer wait before the next timed read", async () => {
    const feed = served(() => ({ rows: [row("email.send")] }));
    const { request } = show({ "activity.list": feed.handler });
    await flush(50);
    feed.state.answer = () => {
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

  it("keeps the rows when Show more fails for a passing reason, asks only for that page again, and is not called stale", async () => {
    let failMore = true;
    const { request } = show({
      "activity.list": (params) => {
        if (!(params as { cursor?: string }).cursor) return { rows: [row("a")], nextCursor: "c2" };
        if (failMore) throw new RpcError({ code: "UNAVAILABLE", message: "Busy.", retryable: true });
        return { rows: [row("b")] };
      },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(5_000);
    expect(screen.getByText("Couldn't load more activity.")).toBeTruthy();
    expect(actions()).toEqual(["a"]);
    expect(screen.queryByText(STALE)).toBeNull();
    // The loaded page is not read again because a further one failed: only that page is asked for.
    const asked = calls(request).map((c) => c[1]);
    expect(asked[0]).toEqual({});
    expect(asked.slice(1).every((p) => (p as { cursor?: string }).cursor === "c2")).toBe(true);
    failMore = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(actions()).toEqual(["a", "b"]);
    expect(screen.queryByText("Couldn't load more activity.")).toBeNull();
  });

  it("does not call the feed out of date while a recheck after a failed Show more is still reading", async () => {
    let first: () => unknown = () => ({ rows: [row("a")], nextCursor: "c2" });
    show({
      "activity.list": (params) => {
        if (!(params as { cursor?: string }).cursor) return first();
        throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
      },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    first = hang;
    await flush(HELD_RECHECK_MS);
    expect(actions()).toEqual(["a"]);
    expect(screen.queryByText(STALE)).toBeNull();
  });

  it("shows a loading placeholder first, and offers a retry instead of loading forever when offline", async () => {
    show({ "activity.list": hang });
    await flush(50);
    expect(busy()).toBeTruthy();
    cleanup();
    act(() => onlineManager.setOnline(false));
    show({ "activity.list": noAnswer });
    await flush(5_000);
    expect(busy()).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
