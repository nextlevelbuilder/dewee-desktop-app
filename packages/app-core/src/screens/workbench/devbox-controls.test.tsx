// @vitest-environment jsdom
import {
  ClientError,
  DEMO_CAPABILITIES,
  DEVBOX_NOT_DONE,
  DEVBOX_NOT_REPEATED,
  DEVBOX_NOT_SENT,
  type Locale,
  NoAnswerError,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { WORKSPACE_UNCONFIRMED } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import WorkbenchScreen from ".";
import { FOLLOW_LIMIT_MS } from "./use-devbox-control";
import { FOLLOW_MS } from "./use-devboxes";

const box = (state: string, extra: object = {}) => ({
  id: "00000000-0000-4000-8000-0000000000b1",
  name: "build",
  state,
  preset: "small",
  revision: `r-${state}`,
  can_control: true,
  ...extra,
});
const OTHER = { id: "00000000-0000-4000-8000-0000000000b2", name: "review" };

const enter = (workspace: string, person = "u_1") =>
  useSession.setState({ workspace: { id: workspace, name: workspace }, user: { id: person, name: person } });

const refuse =
  (
    relayCode: string,
    { code = "FAILED_PRECONDITION", reason, retryable = false }: { code?: string; reason?: string; retryable?: boolean } = {},
  ) =>
  (): never => {
    throw new RpcError({ code, message: relayCode, retryable, details: { relayCode, ...(reason && { reason }) } });
  };

/** A server whose boxes the test can change, and what it was sent. */
function server(first: object[], actions: Handlers = {}, { locale = "en", control = true }: { locale?: Locale; control?: boolean } = {}) {
  const state = { boxes: first, list: undefined as undefined | (() => unknown) };
  const { request } = renderScreen(<WorkbenchScreen />, {
    handlers: {
      "devboxes.list": () => (state.list ? state.list() : { devboxes: state.boxes, truncated: false }),
      "devboxes.tasks": () => ({ tasks: [] }),
      ...actions,
    },
    locale,
    capabilities: { ...DEMO_CAPABILITIES, workbench: "live", "devbox-control": control ? "live" : "dark" },
  });
  const sent = (method: string) => request.mock.calls.filter((c) => c[0] === method).map((c) => c[1]);
  return { state, sent, actions: () => request.mock.calls.filter((c) => /^devboxes\.(wake|sleep|stop)$/.test(String(c[0]))) };
}

const button = (name: string) => screen.findByRole("button", { name });
/** What the box's own live region says; the tasks below have one of theirs. */
const note = () =>
  within(document.querySelector("section[aria-labelledby=devbox-name]") as HTMLElement).getByRole("status").textContent ?? "";
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** An answer the test gives when it is ready. */
function pending() {
  let answer: (value: unknown) => void = () => {};
  const promise = new Promise((resolve) => {
    answer = resolve;
  });
  return { handler: () => promise, answer };
}

beforeEach(() => enter("ws_1"));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.setState(useSession.getInitialState(), true);
});

describe("Which DevBox controls are offered", () => {
  it.each([
    ["the server or the sign-in does not cover control", box("ready"), false],
    ["this person may not control the box", box("ready", { can_control: false }), true],
    ["the server does not say whether they may", box("ready", { can_control: undefined }), true],
    ["the box carries no revision", box("ready", { revision: undefined }), true],
  ])("offers none when %s", async (_label, shown, control) => {
    server([shown], {}, { control });
    await screen.findByText("No tasks yet");
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Controls" })).toBeNull();
  });

  it.each([
    ["sleeping", ["Wake"]],
    ["stopped", ["Start"]],
    ["ready", ["Put to sleep", "Stop"]],
    ["provisioning", []],
    ["failed", []],
    ["unprovisioned", []],
    ["migrating", []],
  ])("fits a box that is %s", async (state, names) => {
    server([box(state)]);
    await screen.findByText("No tasks yet");
    expect(screen.queryAllByRole("button").map((b) => b.textContent)).toEqual(names);
  });

  it("tells sleep from stop, and says a woken box keeps running", async () => {
    server([box("ready")]);
    const describe = async (name: string) =>
      document.getElementById((await button(name)).getAttribute("aria-describedby") ?? "")?.textContent;
    expect(await describe("Put to sleep")).toMatch(/queued for it can wake it again/);
    expect(await describe("Stop")).toMatch(/stays off until someone starts it, even when work is queued/);
    cleanup();
    server([box("sleeping")]);
    expect(await describe("Wake")).toMatch(/runs until someone puts it to sleep\. It never goes to sleep by itself/);
    cleanup();
    server([box("stopped")]);
    expect(await describe("Start")).toMatch(/runs until someone puts it to sleep\. It never goes to sleep by itself/);
  });

  it("speaks Vietnamese", async () => {
    server([box("ready")], { "devboxes.sleep": () => ({ devbox: box("sleeping"), checks_waiting: true }) }, { locale: "vi" });
    fireEvent.click(await button("Cho ngủ"));
    await waitFor(() => expect(note()).toMatch(/DevBox đang ngủ.*còn chờ được kiểm tra/));
    expect(await button("Đánh thức")).toBeTruthy();
  });
});

describe("Sending a DevBox action", () => {
  it("sends one request for a double press, with the revision shown and no interruption", async () => {
    const wait = pending();
    const s = server([box("ready")], { "devboxes.sleep": wait.handler });
    const sleep = await button("Put to sleep");
    act(() => {
      sleep.click();
      sleep.click();
    });
    fireEvent.click(await button("Stop"));
    expect(note()).toMatch(/Putting the DevBox to sleep/);
    expect(sleep.getAttribute("aria-disabled")).toBe("true");
    expect(s.actions().map((c) => [c[0], c[1]])).toEqual([["devboxes.sleep", { devboxId: box("ready").id, revision: "r-ready" }]]);
    await act(async () => wait.answer({ devbox: box("sleeping") }));
    await waitFor(() => expect(note()).toMatch(/The DevBox is asleep/));
    expect(note()).not.toMatch(/checks/);
    expect(await button("Wake")).toBeTruthy();
    expect(s.actions()).toHaveLength(1);
  });

  it("says when finished work still waits for its checks", async () => {
    server([box("ready")], { "devboxes.stop": () => ({ devbox: box("stopped"), checks_waiting: true }) });
    fireEvent.click(await button("Stop"));
    await waitFor(() => expect(note()).toMatch(/The DevBox is stopped.*Finished work on this DevBox still waits for its checks/));
  });

  it("keeps focus on the pressed button, then moves it to the box's name when the button goes", async () => {
    const wait = pending();
    server([box("sleeping")], { "devboxes.wake": wait.handler });
    const wake = await button("Wake");
    wake.focus();
    fireEvent.click(wake);
    expect(document.activeElement).toBe(wake);
    await act(async () => wait.answer({ devbox: box("ready") }));
    await button("Stop");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "build" }));
  });

  it("does not take focus that was elsewhere", async () => {
    server([box("sleeping")], { "devboxes.wake": () => ({ devbox: box("ready") }) });
    fireEvent.click(await button("Wake"));
    await button("Stop");
    expect(document.activeElement).toBe(document.body);
  });
});

describe("Interrupting work on a DevBox", () => {
  const running = refuse("devbox_tasks_running");
  const stops = () => {
    let n = 0;
    return () => (n++ === 0 ? running() : { devbox: box("stopped") });
  };

  it("asks first, and interrupts only after the person says so", async () => {
    const s = server([box("ready")], { "devboxes.stop": stops() });
    fireEvent.click(await button("Stop"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/build.*interrupts that work/);
    expect(s.actions().map((c) => c[1])).toEqual([{ devboxId: box("ready").id, revision: "r-ready" }]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Interrupt and stop" }));
    await waitFor(() => expect(note()).toMatch(/The DevBox is stopped/));
    expect(s.actions().map((c) => c[1])).toEqual([
      { devboxId: box("ready").id, revision: "r-ready" },
      { devboxId: box("ready").id, revision: "r-ready", interruptTasks: true },
    ]);
  });

  it("sends nothing more when the person keeps the box running, and returns to the button", async () => {
    const s = server([box("ready")], { "devboxes.stop": stops() });
    const stop = await button("Stop");
    stop.focus();
    fireEvent.click(stop);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep it running" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(note()).toMatch(/Nothing was changed/);
    expect(document.activeElement).toBe(stop);
    expect(s.actions()).toHaveLength(1);
  });

  it("confirms the state the person acted on, not one that was read meanwhile", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.sleep": running });
    fireEvent.click(await button("Put to sleep"));
    const dialog = await screen.findByRole("dialog");
    s.state.boxes = [box("ready", { revision: "r-newer" })];
    await later(61_000);
    fireEvent.click(within(dialog).getByRole("button", { name: "Interrupt and put to sleep" }));
    await waitFor(() => expect(s.actions()).toHaveLength(2));
    expect(s.actions()[1]?.[1]).toMatchObject({ revision: "r-ready", interruptTasks: true });
  });

  it("offers no interruption for a wake", async () => {
    server([box("sleeping")], { "devboxes.wake": running });
    fireEvent.click(await button("Wake"));
    await waitFor(() => expect(note()).toMatch(/didn't accept this/));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("A DevBox action that does not succeed", () => {
  it.each([
    [
      "no answer came",
      () => {
        throw new NoAnswerError({ code: "UNAVAILABLE", message: "lost" });
      },
      /result isn't known.*It was not sent again/,
    ],
    [
      "the server does not know the result",
      refuse("runtime_unavailable", { code: "UNAVAILABLE", reason: "devbox_result_unknown" }),
      /result isn't known/,
    ],
    ["the reason is new", refuse("runtime_unavailable", { code: "UNAVAILABLE", reason: "something_new" }), /result isn't known/],
    ["the answer breaks the contract", () => ({ devbox: { ...box("stopped"), state: "Gone Away" } }), /result isn't known/],
    ["the answer is about another box", () => ({ devbox: { ...box("stopped"), ...OTHER } }), /result isn't known/],
    ["the box had changed", refuse("devbox_changed"), /had already changed/],
    ["another change came first", refuse("conflict"), /had already changed/],
    ["the box is busy", refuse("devbox_busy"), /is busy.*in a few seconds/],
    [
      "it can't be reached",
      refuse("runtime_unavailable", { code: "UNAVAILABLE", reason: "devbox_unavailable" }),
      /can't be reached right now.*Nothing was changed/,
    ],
    ["the sign-in was renewed", refuse(DEVBOX_NOT_REPEATED), /Not done yet.*press the button again/],
    ["this person may not", refuse("forbidden", { code: "PERMISSION_DENIED" }), /can't control this DevBox/],
    ["the box is gone", refuse("not_found", { code: "NOT_FOUND" }), /can't be found/],
  ])("says so when %s, reads the box again and sends nothing again", async (_label, handler, words) => {
    const s = server([box("ready")], { "devboxes.stop": handler });
    fireEvent.click(await button("Stop"));
    await waitFor(() => expect(note()).toMatch(words));
    await waitFor(() => expect(s.sent("devboxes.list")).toHaveLength(2));
    await waitFor(async () => expect((await button("Stop")).getAttribute("aria-disabled")).toBeNull());
    expect(s.actions()).toHaveLength(1);
  });

  it("explains that there is no room to wake a box", async () => {
    server([box("stopped")], { "devboxes.wake": refuse("devbox_capacity") });
    fireEvent.click(await button("Start"));
    await waitFor(() => expect(note()).toMatch(/no room.*Another DevBox has to go to sleep or stop first/));
  });

  it.each([
    [
      "it was held back here",
      () => {
        throw new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "held", retryable: true });
      },
      /Not sent/,
    ],
    ["there were too many requests", refuse("rate_limited", { code: "RATE_LIMITED" }), /Too many requests/],
  ])("offers the button again at once when %s", async (_label, handler, words) => {
    const s = server([box("ready")], { "devboxes.stop": handler });
    fireEvent.click(await button("Stop"));
    await waitFor(() => expect(note()).toMatch(words));
    expect((await button("Stop")).getAttribute("aria-disabled")).toBeNull();
    expect(s.sent("devboxes.list")).toHaveLength(1);
  });

  it("shows the new state after an unknown result and lets the person decide from there", async () => {
    const s = server([box("ready")], {
      "devboxes.stop": () => {
        s.state.boxes = [box("stopped")];
        throw new NoAnswerError({ code: "UNAVAILABLE", message: "lost" });
      },
    });
    fireEvent.click(await button("Stop"));
    expect(await button("Start")).toBeTruthy();
    expect(note()).toMatch(/result isn't known.*has been read again/);
    expect(s.actions()).toHaveLength(1);
  });

  it("offers nothing until the box could be read again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.stop": refuse("devbox_changed") });
    const stop = await button("Stop");
    s.state.list = refuse("runtime_unavailable", { code: "UNAVAILABLE", retryable: true });
    fireEvent.click(stop);
    await later(20_000);
    await waitFor(() => expect(document.body.textContent).toMatch(/couldn't be read again yet/));
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(stop);
    expect(s.actions()).toHaveLength(1);
    s.state.list = undefined;
    await later(61_000);
    await waitFor(() => expect(stop.getAttribute("aria-disabled")).toBeNull());
  });

  it("does not take another box's answer for having read this one again", async () => {
    const reread = pending();
    const s = server([box("ready"), box("ready", OTHER)], {
      "devboxes.stop": refuse("devbox_changed"),
      "devboxes.sleep": () => ({ devbox: box("sleeping", OTHER) }),
    });
    const stop = await button("Stop");
    s.state.list = reread.handler;
    fireEvent.click(stop);
    await waitFor(() => expect(note()).toMatch(/had already changed/));
    fireEvent.click(screen.getByRole("button", { name: /^review/ }));
    fireEvent.click(await button("Put to sleep"));
    await waitFor(() => expect(note()).toMatch(/is asleep/));
    fireEvent.click(screen.getByRole("button", { name: /^build/ }));
    expect((await button("Stop")).getAttribute("aria-disabled")).toBe("true");
  });
});

describe("How long a note stays", () => {
  /** One more of the reads that go on by themselves, showing `state` or a newer revision. */
  const reread = async (s: ReturnType<typeof server>, shown: object) => {
    s.state.boxes = [shown];
    await later(61_000);
  };
  const held = () => {
    throw new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "held", retryable: true });
  };

  it.each([
    ["the box is busy", refuse("devbox_busy"), /is busy/],
    ["the box had changed", refuse("devbox_changed"), /had already changed/],
    ["the result is not known", refuse("internal", { code: "INTERNAL" }), /result isn't known/],
    ["the sign-in was renewed", refuse(DEVBOX_NOT_REPEATED), /Not done yet/],
    ["this person may not", refuse("forbidden", { code: "PERMISSION_DENIED" }), /can't control this DevBox/],
    ["it was not sent", held, /Not sent/],
    ["there were too many requests", refuse("rate_limited", { code: "RATE_LIMITED" }), /Too many requests/],
  ])("says that %s until the box moves on, and not again when it comes back", async (_label, handler, words) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.sleep": handler });
    fireEvent.click(await button("Put to sleep"));
    await waitFor(() => expect(note()).toMatch(words));
    await reread(s, box("ready"));
    await reread(s, box("ready"));
    expect(note()).toMatch(words);
    await reread(s, box("sleeping"));
    await button("Wake");
    expect(note()).toBe("");
    await reread(s, box("ready"));
    await button("Stop");
    expect(note()).toBe("");
  });

  it("drops a note about a state the box left and came back to between two reads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.sleep": refuse("devbox_busy") });
    fireEvent.click(await button("Put to sleep"));
    await waitFor(() => expect(note()).toMatch(/is busy/));
    await reread(s, box("ready"));
    await reread(s, box("ready", { revision: "r-later" }));
    expect(note()).toBe("");
  });

  it("does not call a box busy that fell asleep by the time it was read again", async () => {
    const s = server([box("ready")], {
      "devboxes.sleep": () => {
        s.state.boxes = [box("sleeping")];
        return refuse("devbox_busy")();
      },
    });
    fireEvent.click(await button("Put to sleep"));
    await button("Wake");
    await waitFor(() => expect(note()).toBe(""));
  });

  it("says nothing was changed after keeping a box running only while that is so", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.stop": refuse("devbox_tasks_running") });
    fireEvent.click(await button("Stop"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep it running" }));
    await reread(s, box("ready"));
    expect(note()).toMatch(/Nothing was changed/);
    await reread(s, box("stopped"));
    await button("Start");
    expect(note()).toBe("");
  });

  it("does not say nothing was changed when the box stopped while the question was open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.stop": refuse("devbox_tasks_running") });
    fireEvent.click(await button("Stop"));
    const dialog = await screen.findByRole("dialog");
    await reread(s, box("stopped"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it running" }));
    await button("Start");
    expect(note()).toBe("");
  });

  it("does not say nothing was changed when the box went down and came back while the question was open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.stop": refuse("devbox_tasks_running") });
    fireEvent.click(await button("Stop"));
    const dialog = await screen.findByRole("dialog");
    await reread(s, box("ready", { revision: "r-ready-again" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it running" }));
    await button("Stop");
    expect(note()).toBe("");
  });

  it("drops what it said about the result once the box changes again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("ready")], { "devboxes.sleep": () => ({ devbox: box("sleeping") }) });
    fireEvent.click(await button("Put to sleep"));
    await waitFor(() => expect(note()).toMatch(/is asleep/));
    await reread(s, box("sleeping"));
    expect(note()).toMatch(/is asleep/);
    await reread(s, box("ready"));
    await reread(s, box("sleeping"));
    await button("Wake");
    expect(note()).toBe("");
  });
});

describe("An action that was certainly not carried out", () => {
  const nothingChanged = /Nothing was changed|was not changed/;
  const details = (relay_code: string, extra: object = {}) => ({ details: { relay_code, ...extra } });

  it.each([
    [
      "the app could not send it",
      () => {
        throw new ClientError("incomplete-request", { code: "UNAVAILABLE", message: "", ...details(DEVBOX_NOT_SENT) });
      },
      /Not sent/,
    ],
    [
      "the app refused to send it",
      () => {
        throw new ClientError("incomplete-request", { code: "INVALID_REQUEST", message: "" });
      },
      /Not sent/,
    ],
    [
      "the server refused it and the sign-in could not be renewed",
      () => {
        throw new RpcError({ code: "UNAVAILABLE", message: "", ...details(DEVBOX_NOT_DONE) });
      },
      /Not done/,
    ],
    [
      "the server refused it and the account changed",
      () => {
        throw new RpcError({ code: "ACCOUNT_CHANGED", message: "", ...details(DEVBOX_NOT_DONE) });
      },
      /Not done/,
    ],
    [
      "the certificate changed",
      () => {
        throw new NoAnswerError({ code: "UNAVAILABLE", message: "", ...details("no_answer", { certificate_changed: true }) });
      },
      /certificate changed.*Ask your IT team/,
    ],
    ["the server didn't take it", refuse("invalid_request", { code: "INVALID_REQUEST" }), /didn't accept this/],
    ["the box is gone", refuse("not_found", { code: "NOT_FOUND" }), /can't be found/],
  ])("says nothing was changed when %s", async (_label, handler, words) => {
    const s = server([box("ready")], { "devboxes.stop": handler });
    fireEvent.click(await button("Stop"));
    await waitFor(() => expect(note()).toMatch(words));
    expect(note()).toMatch(nothingChanged);
    expect(note()).not.toMatch(/isn't known/);
    expect(s.actions()).toHaveLength(1);
  });

  it.each([
    ["the account changed after it was sent", { code: "ACCOUNT_CHANGED", message: "", ...details("account_changed") }],
    ["the server failed", { code: "INTERNAL", message: "", ...details("internal") }],
    ["the certificate flag is not exactly true", { code: "UNAVAILABLE", message: "", ...details("x", { certificate_changed: "true" }) }],
  ])("keeps the result unknown when %s", async (_label, shape) => {
    server([box("ready")], {
      "devboxes.stop": () => {
        throw new RpcError(shape);
      },
    });
    fireEvent.click(await button("Stop"));
    await waitFor(() => expect(note()).toMatch(/result isn't known/));
    expect(note()).not.toMatch(nothingChanged);
  });
});

describe("A decision that waits on another DevBox", () => {
  const entry = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
  const announced = () => document.querySelector("main > [role=status]") as HTMLElement;

  /** Stop was pressed on "build", then "review" was chosen; the answer comes after that. */
  async function away(locale: Locale = "en") {
    const wait = pending();
    const s = server(
      [box("ready"), box("ready", OTHER)],
      {
        "devboxes.stop": async () => {
          await wait.handler();
          return refuse("devbox_tasks_running")();
        },
      },
      { locale },
    );
    fireEvent.click(await button(locale === "vi" ? "Dừng" : "Stop"));
    fireEvent.click(entry("review"));
    expect(announced().textContent).toBe("");
    await act(async () => wait.answer(undefined));
    return s;
  }

  it("shows it on that box's entry and announces it, without a dialog or a second request", async () => {
    const s = await away();
    await waitFor(() => expect(entry("build").textContent).toMatch(/Waiting for your answer/));
    expect(entry("review").textContent).not.toMatch(/Waiting/);
    expect(announced().getAttribute("role")).toBe("status");
    expect(announced().textContent).toMatch(/build.*Choose it to decide/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "review" })).toBeTruthy();
    expect(note()).toBe("");
    expect(s.actions()).toHaveLength(1);
  });

  it("asks once the person chooses that box, and interrupts only after a yes", async () => {
    const s = await away();
    await waitFor(() => expect(entry("build").textContent).toMatch(/Waiting/));
    fireEvent.click(entry("build"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/Stop.*build/);
    expect(announced().textContent).toBe("");
    expect(s.actions()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it running" }));
    expect(document.body.textContent).not.toMatch(/Waiting for your answer/);
    expect(s.actions()).toHaveLength(1);
  });

  it("says it in Vietnamese", async () => {
    await away("vi");
    await waitFor(() => expect(entry("build").textContent).toMatch(/Đang chờ bạn quyết định/));
    expect(announced().textContent).toMatch(/build.*Hãy chọn DevBox này để quyết định/);
  });
});

describe("Following a DevBox that is starting", () => {
  const started = () => ({ devbox: box("provisioning") });
  async function waking() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = server([box("sleeping")], { "devboxes.wake": started });
    const wake = await button("Wake");
    s.state.boxes = [box("provisioning")];
    fireEvent.click(wake);
    await waitFor(() => expect(note()).toMatch(/The DevBox is starting/));
    return s;
  }
  const reads = (s: { sent: (m: string) => unknown[] }) => s.sent("devboxes.list").length;

  it("reads it every few seconds until it is on, then goes back to once a minute", async () => {
    const s = await waking();
    const before = reads(s);
    await later(2 * FOLLOW_MS + 500);
    expect(reads(s) - before).toBe(2);
    s.state.boxes = [box("ready")];
    await later(FOLLOW_MS + 500);
    await waitFor(() => expect(note()).toMatch(/The DevBox is on.*until someone puts it to sleep/));
    const settled = reads(s);
    await later(6 * FOLLOW_MS);
    expect(reads(s)).toBe(settled);
    expect(s.actions()).toHaveLength(1);
  });

  it("says when it didn't start", async () => {
    const s = await waking();
    s.state.boxes = [box("failed")];
    await later(FOLLOW_MS + 500);
    await waitFor(() => expect(note()).toMatch(/didn't start/));
  });

  it("stops asking every few seconds after a while, and says so", async () => {
    const s = await waking();
    await later(FOLLOW_LIMIT_MS + 1_000);
    await waitFor(() => expect(note()).toMatch(/still starting.*once a minute/));
    const before = reads(s);
    await later(6 * FOLLOW_MS);
    expect(reads(s) - before).toBeLessThanOrEqual(1);
  });

  it("stops when the screen closes", async () => {
    const s = await waking();
    cleanup();
    const before = reads(s);
    await later(6 * FOLLOW_MS);
    expect(reads(s)).toBe(before);
  });

  it.each([
    ["workspace", () => enter("ws_2")],
    ["account", () => enter("ws_1", "u_2")],
  ])("stops when the %s changes", async (_label, change) => {
    const s = await waking();
    s.state.boxes = [box("provisioning", { name: "elsewhere" })];
    act(change);
    await screen.findByRole("heading", { name: "elsewhere" });
    expect(document.body.textContent).not.toMatch(/The DevBox is starting/);
    const before = reads(s);
    await later(6 * FOLLOW_MS);
    expect(reads(s)).toBe(before);
  });
});

describe("An answer that comes late", () => {
  it.each([
    ["workspace", () => enter("ws_2"), "answers"],
    ["account", () => enter("ws_1", "u_2"), "answers"],
    ["workspace", () => enter("ws_2"), "is refused"],
  ])("shows nothing once the %s has changed (it %s)", async (_label, change, how) => {
    const wait = pending();
    const s = server([box("ready")], {
      "devboxes.stop": async () => {
        await wait.handler();
        return how === "answers" ? { devbox: box("stopped") } : refuse("devbox_tasks_running")();
      },
    });
    fireEvent.click(await button("Stop"));
    s.state.boxes = [box("ready", { name: "elsewhere" })];
    act(change);
    await screen.findByRole("heading", { name: "elsewhere" });
    const before = s.sent("devboxes.list").length;
    await act(async () => wait.answer(undefined));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(note()).toBe("");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await button("Stop")).getAttribute("aria-disabled")).toBeNull();
    expect(s.sent("devboxes.list")).toHaveLength(before);
  });

  it.each([
    ["succeeds", () => ({ devbox: box("stopped") })],
    ["is refused", refuse("devbox_changed")],
  ])("leaves the page as it is when it %s after the person left the workspace and came back", async (_label, handler) => {
    const wait = pending();
    const s = server([box("ready")], {
      "devboxes.stop": async () => {
        await wait.handler();
        return handler();
      },
    });
    fireEvent.click(await button("Stop"));
    s.state.boxes = [box("ready", { name: "elsewhere" })];
    act(() => enter("ws_2"));
    await screen.findByRole("heading", { name: "elsewhere" });
    s.state.boxes = [box("ready", { name: "newer" })];
    act(() => enter("ws_1"));
    await screen.findByRole("heading", { name: "newer" });
    const before = s.sent("devboxes.list").length;
    await act(async () => wait.answer(undefined));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByRole("heading", { name: "newer" })).toBeTruthy();
    expect(await button("Stop")).toBeTruthy();
    expect(s.sent("devboxes.list")).toHaveLength(before);
  });
});
