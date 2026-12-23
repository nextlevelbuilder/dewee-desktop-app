// @vitest-environment jsdom
import { DEMO_CAPABILITIES, type Locale, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { HELD_RECHECK_MS } from "../../shared/held-read";
import { useSession } from "../../shell/session";
import WorkbenchScreen from ".";
import { SHOWN_GAP_MS } from "./use-devboxes";

const BUILD = { id: "00000000-0000-4000-8000-0000000000b1", name: "build", state: "sleeping", preset: "small" };
const REVIEW = { id: "00000000-0000-4000-8000-0000000000b2", name: "review", state: "ready", preset: "large" };
const QUEUED = {
  id: "00000000-0000-4000-8000-0000000000c2",
  runtime: "codex",
  state: "queued",
  created_at: "2026-12-23T01:10:00Z",
  started_at: null,
  finished_at: null,
};
const DONE = {
  id: "00000000-0000-4000-8000-0000000000c1",
  runtime: "claude",
  state: "succeeded",
  created_at: "2026-12-23T01:00:00Z",
  started_at: "2026-12-23T01:00:05Z",
  finished_at: "2026-12-23T01:04:00Z",
};

const list = (...devboxes: object[]) => ({ devboxes, truncated: false });
/** The handlers of a server with these boxes, each with the same tasks. */
const serving = (devboxes: object[], tasks: object[] = []): Handlers => ({
  "devboxes.list": () => list(...devboxes),
  "devboxes.tasks": () => ({ tasks }),
});
const show = (handlers: Handlers, locale: Locale = "en") =>
  renderScreen(<WorkbenchScreen />, { handlers, locale, capabilities: { ...DEMO_CAPABILITIES, workbench: "live" } });

const refuse =
  (code: string, relayCode: string, extra: { retryable?: boolean; retryAfterMs?: number } = {}) =>
  (): never => {
    throw new RpcError({ code, message: relayCode, retryable: extra.retryable ?? false, ...extra, details: { relayCode } });
  };
const calls = (request: { mock: { calls: unknown[][] } }, method: string) => request.mock.calls.filter((c) => c[0] === method);
const picker = () => screen.queryByRole("navigation", { name: "Choose a DevBox" });
const enter = (workspace: string, person = "u_1") =>
  useSession.setState({ workspace: { id: workspace, name: workspace }, user: { id: person, name: person } });

/** The Workbench beside a control that leaves it and comes back. */
function Leavable() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(!open)}>
        Leave or return
      </button>
      {open && <WorkbenchScreen />}
    </>
  );
}

beforeEach(() => enter("ws_1"));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  useSession.setState(useSession.getInitialState(), true);
});

describe("The Workbench on a server that serves DevBoxes", () => {
  it("shows a single box with its state, size and recent tasks, and no selector", async () => {
    const { request } = show(serving([BUILD], [QUEUED, DONE]));
    expect(await screen.findByRole("heading", { name: "build" })).toBeTruthy();
    expect(picker()).toBeNull();
    expect(screen.getByText("Size: Small")).toBeTruthy();
    const tasks = within(await screen.findByRole("list", { name: "Recent tasks" })).getAllByRole("listitem");
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.textContent).toMatch(/Codex.*Waiting.*Added.*Not started yet/);
    expect(tasks[1]?.textContent).toMatch(/Claude.*Done.*Started.*Finished/);
    expect(calls(request, "devboxes.list")[0]?.[1]).toEqual({});
    expect(calls(request, "devboxes.tasks")[0]?.[1]).toEqual({ devboxId: BUILD.id });
  });

  it("says a sleeping box stays asleep, offers no control for it and shows nothing from the demo board", async () => {
    show(serving([BUILD], [DONE]));
    expect(await screen.findByText("This DevBox is asleep. Looking at it here doesn't wake it.")).toBeTruthy();
    expect(screen.getByText("Asleep")).toBeTruthy();
    await screen.findByRole("list", { name: "Recent tasks" });
    expect(screen.queryAllByRole("button")).toEqual([]);
    for (const role of ["log", "textbox", "dialog"]) expect(screen.queryByRole(role)).toBeNull();
    expect(document.body.textContent).not.toMatch(/terminal|DEMO DATA|42 passed/i);
  });

  it("switches between boxes from the selector and reads the chosen one's tasks", async () => {
    const { request } = show({
      "devboxes.list": () => list(BUILD, REVIEW),
      "devboxes.tasks": (params) => ({ tasks: (params as { devboxId: string }).devboxId === REVIEW.id ? [QUEUED] : [DONE] }),
    });
    expect(await screen.findByText("Claude")).toBeTruthy();
    const nav = picker() as HTMLElement;
    expect(within(nav).getByRole("button", { name: "build Asleep" }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(within(nav).getByRole("button", { name: "review Ready" }));
    expect(screen.queryByText("Claude")).toBeNull();
    expect(await screen.findByText("Codex")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "review" })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "review Ready" }).getAttribute("aria-current")).toBe("true");
    expect(calls(request, "devboxes.tasks").map((c) => c[1])).toEqual([{ devboxId: BUILD.id }, { devboxId: REVIEW.id }]);
  });

  it("keeps values it does not know under their own names", async () => {
    // `constructor` is also a property of every object, so a careless lookup would find it.
    show(serving([{ ...BUILD, state: "migrating", preset: "gpu-2x" }], [{ ...DONE, runtime: "constructor", state: "constructor" }]));
    expect(await screen.findByText("Unknown state (migrating)")).toBeTruthy();
    expect(screen.getByText("Your server reports a state this version of Dewee doesn't know yet.")).toBeTruthy();
    expect(screen.getByText("Size: gpu-2x")).toBeTruthy();
    expect(await screen.findByText("Unknown state (constructor)")).toBeTruthy();
    expect(screen.getByText("constructor")).toBeTruthy();
  });

  it("sets each name apart, and calls a blank one unnamed", async () => {
    show(
      serving([
        { ...BUILD, name: " \u05d1\u05e0\u05d9\u05d9\u05d4 " },
        { ...REVIEW, name: "   " },
      ]),
    );
    const names = () => [...document.querySelectorAll("bdi")].map((el) => el.textContent);
    await screen.findByRole("heading", { level: 2 });
    expect(names()).toEqual(["\u05d1\u05e0\u05d9\u05d9\u05d4", "\u05d1\u05e0\u05d9\u05d9\u05d4"]);
    fireEvent.click(screen.getByRole("button", { name: "Unnamed DevBox Ready" }));
    expect(screen.getByRole("heading", { name: "Unnamed DevBox" })).toBeTruthy();
  });

  it("speaks Vietnamese", async () => {
    show(serving([BUILD], [DONE]), "vi");
    expect(await screen.findByText("DevBox này đang ngủ. Xem ở đây không đánh thức DevBox.")).toBeTruthy();
    expect(await screen.findByText("Xong")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Việc gần đây" })).toBeTruthy();
  });

  it("says so while loading, when there is no box, and when a box has no tasks", async () => {
    show({ "devboxes.list": () => new Promise(() => {}) });
    expect(screen.getByRole("status", { name: "Loading DevBoxes" })).toBeTruthy();
    cleanup();
    show(serving([]));
    expect(await screen.findByText("No DevBoxes to show")).toBeTruthy();
    cleanup();
    show(serving([REVIEW]));
    expect(await screen.findByText("No tasks yet")).toBeTruthy();
  });

  it("says when the list or the tasks are cut short", async () => {
    const tasks = Array.from({ length: 50 }, (_, i) => ({ ...DONE, id: `task-${i}` }));
    show({ "devboxes.list": () => ({ devboxes: [BUILD, REVIEW], truncated: true }), "devboxes.tasks": () => ({ tasks }) });
    expect(await screen.findByText(/Only the first 2 DevBoxes are listed/)).toBeTruthy();
    expect(await screen.findByText(/These are the 50 most recent tasks/)).toBeTruthy();
    cleanup();
    show(serving([BUILD, REVIEW], tasks.slice(1)));
    await screen.findByRole("list", { name: "Recent tasks" });
    expect(document.body.textContent).not.toMatch(/Only the first|most recent tasks/);
  });

  it.each([
    ["en", "There are DevBoxes you can open, but your server didn't list any of them here.", "No DevBoxes to show"],
    ["vi", "Có những DevBox bạn mở được, nhưng máy chủ chưa liệt kê DevBox nào ở đây.", "Chưa có DevBox nào"],
  ] as const)("does not call a cut-short list without rows empty (%s)", async (locale, note, empty) => {
    show({ "devboxes.list": () => ({ devboxes: [], truncated: true }) }, locale);
    expect(await screen.findByText(note)).toBeTruthy();
    expect(screen.queryByText(empty)).toBeNull();
  });
});

describe("A DevBox read that fails", () => {
  it.each([
    ["the sign-in lacks the scope", refuse("PERMISSION_DENIED", "scope_required"), "Sign in again", "link"],
    ["the person has no access", refuse("PERMISSION_DENIED", "forbidden"), "You don't have access to this", "text"],
    ["the workspace is inactive", refuse("PERMISSION_DENIED", "workspace_inactive"), "This workspace is inactive", "text"],
    ["DevBoxes were switched off", refuse("NOT_IMPLEMENTED", "client_unavailable"), "Not available on this server", "text"],
    ["DevBoxes are down", refuse("UNAVAILABLE", "runtime_unavailable", { retryable: true, retryAfterMs: 9_000 }), "Try again", "button"],
    [
      "the reply breaks the contract",
      () => ({ devboxes: [{ ...BUILD, state: "Going to sleep" }], truncated: false }),
      /can't read yet/,
      "text",
    ],
  ])("explains it when %s", async (_label, handler, expected, as) => {
    const { request } = show({ "devboxes.list": handler });
    expect(await (as === "text" ? screen.findByText(expected) : screen.findByRole(as, { name: expected }))).toBeTruthy();
    expect(screen.queryByText("No DevBoxes to show")).toBeNull();
    expect(calls(request, "devboxes.tasks")).toEqual([]);
  });

  it("sends a sign-in that lacks the scope to sign in, not to an admin", async () => {
    show({ "devboxes.list": refuse("PERMISSION_DENIED", "scope_required") });
    expect((await screen.findByRole("link", { name: "Sign in again" })).getAttribute("href")).toBe("/login");
    expect(screen.queryByText("You don't have access to this")).toBeNull();
  });

  it("does not send the person to an admin for access when the workspace is inactive", async () => {
    show({ "devboxes.list": () => list(BUILD), "devboxes.tasks": refuse("PERMISSION_DENIED", "workspace_inactive") });
    expect(await screen.findByText(/Switch to another workspace/)).toBeTruthy();
    expect(screen.queryByText("You don't have access to this")).toBeNull();
  });

  it("tries the read even while the browser reports no network", async () => {
    onlineManager.setOnline(false);
    show(serving([BUILD]));
    expect(await screen.findByRole("heading", { name: "build" })).toBeTruthy();
  });

  it("keeps the box and explains only its tasks when they cannot be read", async () => {
    show({ "devboxes.list": () => list(BUILD), "devboxes.tasks": refuse("NOT_FOUND", "not_found") });
    expect(await screen.findByText("This DevBox may have been removed, or it isn't shared with you any more.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "build" })).toBeTruthy();
    expect(screen.queryByText("No tasks yet")).toBeNull();
  });

  it("keeps what was read after a passing failure, marked, and drops it once access is withdrawn", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: () => unknown = () => list(BUILD);
    show({ "devboxes.list": () => answer(), "devboxes.tasks": () => ({ tasks: [] }) });
    await screen.findByRole("heading", { name: "build" });
    answer = refuse("UNAVAILABLE", "runtime_unavailable", { retryable: true, retryAfterMs: 9_000 });
    await act(() => vi.advanceTimersByTimeAsync(HELD_RECHECK_MS + 1_000));
    expect(await screen.findByText("Couldn't refresh the DevBoxes. This may be out of date.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "build" })).toBeTruthy();
    answer = refuse("PERMISSION_DENIED", "forbidden");
    await act(() => vi.advanceTimersByTimeAsync(HELD_RECHECK_MS + 1_000));
    expect(await screen.findByText("You don't have access to this")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "build" })).toBeNull();
  });
});

describe("Keeping the DevBoxes current", () => {
  it("asks again once a minute while shown, never while hidden, and at once when shown again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { request } = show(serving([BUILD], [DONE]));
    await screen.findByText("Claude");
    const asked = () => [calls(request, "devboxes.list").length, calls(request, "devboxes.tasks").length];
    expect(asked()).toEqual([1, 1]);
    await act(() => vi.advanceTimersByTimeAsync(HELD_RECHECK_MS + 1_000));
    expect(asked()).toEqual([2, 2]);
    act(() => focusManager.setFocused(false));
    await act(() => vi.advanceTimersByTimeAsync(5 * HELD_RECHECK_MS));
    expect(asked()).toEqual([2, 2]);
    await act(async () => focusManager.setFocused(true));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(asked()).toEqual([3, 3]);
  });

  it("asks once when the page is shown again many times in quick succession", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { request } = show(serving([BUILD], [DONE]));
    await screen.findByText("Claude");
    const asked = () => [calls(request, "devboxes.list").length, calls(request, "devboxes.tasks").length];
    const comeBack = async () => {
      act(() => focusManager.setFocused(false));
      await act(async () => focusManager.setFocused(true));
      await act(() => vi.advanceTimersByTimeAsync(10));
    };
    for (let i = 0; i < 40; i++) await comeBack();
    expect(asked()).toEqual([1, 1]);
    await act(() => vi.advanceTimersByTimeAsync(SHOWN_GAP_MS));
    for (let i = 0; i < 40; i++) await comeBack();
    expect(asked()).toEqual([2, 2]);
  });

  it("keeps the same gap after a failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { request } = show({ "devboxes.list": refuse("PERMISSION_DENIED", "forbidden") });
    await screen.findByText("You don't have access to this");
    const before = calls(request, "devboxes.list").length;
    act(() => focusManager.setFocused(false));
    await act(async () => focusManager.setFocused(true));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(calls(request, "devboxes.list")).toHaveLength(before);
  });

  it("holds nothing once the page is left", async () => {
    let answer: () => unknown = () => list(BUILD);
    renderScreen(<Leavable />, {
      handlers: { "devboxes.list": () => answer(), "devboxes.tasks": () => ({ tasks: [] }) },
      capabilities: { ...DEMO_CAPABILITIES, workbench: "live" },
    });
    await screen.findByRole("heading", { name: "build" });
    answer = () => new Promise(() => {});
    const move = () => fireEvent.click(screen.getByRole("button", { name: "Leave or return" }));
    move();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    move();
    expect(screen.getByRole("status", { name: "Loading DevBoxes" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "build" })).toBeNull();
  });

  it("waits as long as a rate limit asks, also when the page is shown again meanwhile", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let limited = false;
    const { request } = show({
      "devboxes.list": () => (limited ? refuse("RATE_LIMITED", "rate_limited", { retryable: true, retryAfterMs: 180_000 })() : list(BUILD)),
      "devboxes.tasks": () => ({ tasks: [] }),
    });
    await screen.findByRole("heading", { name: "build" });
    limited = true;
    await act(() => vi.advanceTimersByTimeAsync(HELD_RECHECK_MS + 1_000));
    expect(calls(request, "devboxes.list")).toHaveLength(2);
    for (let i = 0; i < 3; i++) {
      act(() => focusManager.setFocused(false));
      await act(async () => focusManager.setFocused(true));
      await act(() => vi.advanceTimersByTimeAsync(30_000));
    }
    expect(calls(request, "devboxes.list")).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(calls(request, "devboxes.list")).toHaveLength(3);
  });

  it("never swaps in another box when the one being looked at leaves the list", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let boxes = [BUILD, REVIEW];
    show({ "devboxes.list": () => list(...boxes), "devboxes.tasks": () => ({ tasks: [] }) });
    await screen.findByRole("heading", { name: "build" });
    boxes = [REVIEW];
    await act(() => vi.advanceTimersByTimeAsync(HELD_RECHECK_MS + 1_000));
    expect(await screen.findByText("This DevBox is no longer in the list")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "review" })).toBeNull();
    fireEvent.click(within(picker() as HTMLElement).getByRole("button", { name: "review Ready" }));
    expect(await screen.findByRole("heading", { name: "review" })).toBeTruthy();
  });

  it.each([
    ["workspace", () => enter("ws_2")],
    ["account", () => enter("ws_1", "u_2")],
  ])("starts the choice over when the %s changes", async (_label, change) => {
    let boxes = [BUILD];
    show({ "devboxes.list": () => list(...boxes), "devboxes.tasks": () => ({ tasks: [] }) });
    await screen.findByRole("heading", { name: "build" });
    boxes = [REVIEW];
    act(change);
    expect(await screen.findByRole("heading", { name: "review" })).toBeTruthy();
    expect(screen.queryByText("This DevBox is no longer in the list")).toBeNull();
  });

  it.each([
    ["workspace", () => enter("ws_2")],
    ["account", () => enter("ws_1", "u_2")],
  ])("drops a late answer and the shown boxes when the %s changes", async (_label, change) => {
    const pending: ((boxes: object) => void)[] = [];
    show({ "devboxes.list": () => new Promise((resolve) => pending.push(resolve)), "devboxes.tasks": () => ({ tasks: [] }) });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    act(change);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[0]?.(list(BUILD)));
    expect(screen.queryByRole("heading", { name: "build" })).toBeNull();
    expect(screen.getByRole("status", { name: "Loading DevBoxes" })).toBeTruthy();
    await act(async () => pending[1]?.(list(REVIEW)));
    expect(await screen.findByRole("heading", { name: "review" })).toBeTruthy();
    // Back again: the box and the choice belong to the other side, so this starts from nothing.
    act(() => enter("ws_3"));
    expect(screen.queryByRole("heading", { name: "review" })).toBeNull();
  });
});
