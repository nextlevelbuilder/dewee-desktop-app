// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, RuntimeProvider } from "../../runtime";
import type { RunState } from "./chat-reducer";
import { MessageList, WINDOW_ABOVE } from "./message-list";
import type { ChatMessage } from "./types";

// These draw hundreds of rows, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

/**
 * jsdom has no layout, so the test gives it one: the log is 500px high and its rows are stacked
 * from its top, each as tall as `heightOf` says (an empty stretch as tall as its style).
 */
const VIEW = 500;
let extra: Record<string, number> = {};
let resized: (() => void)[] = [];
let width = 800;
const heightOf = (li: Element): number => {
  // Only an empty stretch is hidden (reading `style` of every row is slow in jsdom).
  if (li.hasAttribute("aria-hidden")) return Number.parseFloat((li as HTMLElement).style.height);
  const key = (li as HTMLElement).dataset.row ?? "";
  return (40 + (Number(key.replace(/\D/g, "")) % 3) * 20) * (800 / width) + (extra[key] ?? 0);
};
const total = (ol: Element) => [...ol.children].reduce((sum, li) => sum + heightOf(li), 0);
const rect = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;

beforeEach(() => {
  extra = {};
  resized = [];
  width = 800;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(VIEW);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    const ol = this.querySelector("ol");
    return ol ? Math.max(VIEW, total(ol)) : 0;
  });
  // A real log cannot scroll past its ends.
  const tops = new WeakMap<HTMLElement, number>();
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
    return Math.min(tops.get(this) ?? 0, Math.max(0, this.scrollHeight - VIEW));
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (this: HTMLElement, top: number) {
    tops.set(this, Math.max(0, Math.min(top, this.scrollHeight - VIEW)));
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const log = this.closest<HTMLElement>("section.cv-list");
    if (!log || this === log) return rect(0, VIEW);
    const ol = log.querySelector("ol") as Element;
    let y = -log.scrollTop;
    if (this === ol) return rect(y, total(ol));
    for (const li of ol.children) {
      if (li === this) return rect(y, heightOf(li));
      y += heightOf(li);
    }
    return rect(0, 0);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const msg = (n: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${n}`,
  author: { kind: "person", name: "Mai" },
  text: `Message ${n}`,
  ...over,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const handlers = {};

function list(messages: ChatMessage[], run: RunState | null = null, platform: Platform = "web") {
  return (
    <RuntimeProvider
      runtime={{
        platform,
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <MessageList
        label="Messages"
        messages={messages}
        run={run}
        agentName="Agent"
        names={[]}
        handlers={handlers}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
      />
    </RuntimeProvider>
  );
}

const log = () => screen.getByRole("region", { name: "Messages" });
const mounted = () => [...log().querySelectorAll<HTMLElement>("li.msg")];
const row = (n: number) => log().querySelector<HTMLElement>(`li[data-row="m${n}"]`);
const topOf = (n: number) => row(n)?.getBoundingClientRect().top;
const fromEnd = () => log().scrollHeight - log().scrollTop - VIEW;
const scrollTo = (top: number) => {
  log().scrollTop = top;
  fireEvent.scroll(log());
};
const layoutChanged = () =>
  act(() => {
    for (const callback of resized) callback();
  });
/** A message that starts inside the view. */
const inView = () => {
  const li = mounted().find((x) => x.getBoundingClientRect().top >= 0) as HTMLElement;
  return { n: Number(li.dataset.row?.slice(1)), top: li.getBoundingClientRect().top };
};
const streaming = (text: string): RunState => ({ status: "running", text, thinking: false, tools: [] });

describe("a long conversation", () => {
  it("mounts every row up to the threshold, as plain list items", () => {
    render(list(range(1, WINDOW_ABOVE)));
    expect(mounted()).toHaveLength(WINDOW_ABOVE);
    expect(log().querySelector("[aria-setsize], ol > li[aria-hidden]")).toBeNull();
  });

  it("mounts only the rows near the view, at the newest first", () => {
    render(list(range(1, 10_000)));
    expect(mounted().length).toBeLessThan(80);
    expect(row(10_000)).not.toBeNull();
    expect(fromEnd()).toBe(0);
    // Each row says its place among all of them.
    expect(row(10_000)?.getAttribute("aria-posinset")).toBe("10000");
    expect(row(10_000)?.getAttribute("aria-setsize")).toBe("10000");
  });

  it("fills the view wherever the reader scrolls", () => {
    render(list(range(1, 10_000)));
    for (const part of [0.5, 0.1, 0.93, 0]) {
      scrollTo(log().scrollHeight * part);
      const rows = mounted();
      expect(rows[0]?.getBoundingClientRect().top).toBeLessThanOrEqual(0);
      expect(rows.at(-1)?.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(VIEW);
      expect(rows.length).toBeLessThan(120);
    }
    expect(row(1)).not.toBeNull();
  });

  it.each([
    ["short", 40],
    ["long", 1000],
  ])("keeps the message being read in place in a %s conversation", (_, count) => {
    let messages = range(1001, 1000 + count);
    const view = render(list(messages));
    scrollTo(log().scrollHeight * 0.4);
    const { n, top } = inView();
    const show = (next: ChatMessage[], run: RunState | null = null) => {
      messages = next;
      view.rerender(list(messages, run));
      expect(topOf(n)).toBeCloseTo(top);
    };
    show([...range(951, 1000), ...messages]);
    show([...messages, msg(9001)]);
    show(messages, streaming("half an"));
    show(messages, streaming("half an answer"));
    expect(mounted().some((li) => li.dataset.row === "run:")).toBe(true);
    show([...messages, msg(9002, { author: { kind: "agent", name: "Agent" } })]);
    // A reconnect reads the same messages again, as new objects.
    show(messages.map((m) => ({ ...m })));
    show(messages.filter((m) => m.id !== `m${n - 2}`));
    // An image above gets its height, without a render.
    const above = mounted().findLast((li) => li.getBoundingClientRect().bottom < 0) as HTMLElement;
    extra[above.dataset.row as string] = 333;
    layoutChanged();
    expect(topOf(n)).toBeCloseTo(top);
  });

  it("holds the nearest message left when the one being read is removed", () => {
    const messages = range(1, 1000);
    const view = render(list(messages));
    scrollTo(log().scrollHeight * 0.5);
    const { n } = inView();
    const below = topOf(n + 2);
    const gone = [`m${n - 1}`, `m${n}`, `m${n + 1}`];
    view.rerender(list(messages.filter((m) => !gone.includes(m.id))));
    expect(topOf(n + 2)).toBeCloseTo(below as number);
  });

  it("follows the end while the reader is there, late heights included, and not once they left", () => {
    const messages = range(1, 1000);
    const view = render(list(messages));
    view.rerender(list([...messages, msg(1001)]));
    expect(fromEnd()).toBe(0);
    extra.m1000 = 400;
    layoutChanged();
    expect(fromEnd()).toBe(0);
    view.rerender(list([...messages, msg(1001)], streaming("half an answer")));
    // The running answer is one more row, after every message.
    const answer = log().querySelector("li[aria-busy=true]");
    expect(answer?.getAttribute("aria-posinset")).toBe("1002");
    expect(row(1001)?.getAttribute("aria-setsize")).toBe("1002");
    expect(fromEnd()).toBe(0);
    view.rerender(list([...messages, msg(1001)]));
    scrollTo(log().scrollTop - 300);
    view.rerender(list([...messages, msg(1001), msg(1002)]));
    expect(fromEnd()).toBeGreaterThanOrEqual(300);
    fireEvent.click(screen.getByRole("button", { name: /Jump to latest/ }));
    expect(fromEnd()).toBe(0);
    expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
  });

  it("does not lose a late height to a scroll event that comes before it is reported", () => {
    render(list(range(1, 1000)));
    extra.m1000 = 300;
    fireEvent.scroll(log());
    layoutChanged();
    expect(fromEnd()).toBe(0);
    scrollTo(log().scrollHeight * 0.4);
    const { n, top } = inView();
    const above = mounted().findLast((li) => li.getBoundingClientRect().bottom < 0) as HTMLElement;
    extra[above.dataset.row as string] = 333;
    fireEvent.scroll(log());
    layoutChanged();
    expect(topOf(n)).toBeCloseTo(top);
    // The reader's own move, in the same frame as another late height, stays theirs.
    extra[above.dataset.row as string] = 433;
    scrollTo(log().scrollTop + 50);
    layoutChanged();
    expect(topOf(n)).toBeCloseTo(top - 50);
  });

  it("leaves a reader a little above the end where they are until the end moves", () => {
    const messages = range(1, 1000);
    const view = render(list(messages));
    scrollTo(log().scrollTop - 60);
    view.rerender(list(messages.map((m) => ({ ...m }))));
    expect(fromEnd()).toBeCloseTo(60);
    // A height above them moves neither them nor the end.
    extra.m980 = 200;
    layoutChanged();
    expect(fromEnd()).toBeCloseTo(60);
    view.rerender(list([...messages, msg(1001)]));
    expect(fromEnd()).toBe(0);
  });

  it("keeps the message being read when the window is resized, though every guessed height changes", () => {
    render(list(Array.from({ length: 1000 }, (_, i) => msg(i + 1, { text: "word ".repeat(60) }))));
    scrollTo(log().scrollHeight * 0.4);
    for (const next of [320, 800, 400]) {
      const { n, top } = inView();
      width = next;
      layoutChanged();
      // Rows partly above the view grow too, and only the first one in view holds still.
      expect(row(n)).not.toBeNull();
      expect(Math.abs((topOf(n) as number) - top)).toBeLessThan(200);
      expect(mounted().at(-1)?.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(VIEW);
    }
  });

  it("does not undo a scroll the browser has not reported yet", () => {
    const messages = range(1, 1000);
    const view = render(list(messages));
    log().scrollTop -= 5000;
    view.rerender(list(messages, streaming("half an answer")));
    // Rows laid out for the first time may shift the distance a little, but the view stays far from the end.
    expect(fromEnd()).toBeGreaterThan(3000);
  });

  it("keeps the view's rows when one more message makes the conversation long", () => {
    const messages = range(1, WINDOW_ABOVE);
    const view = render(list(messages));
    scrollTo(log().scrollHeight * 0.3);
    const { n, top } = inView();
    const before = row(n);
    view.rerender(list([...messages, msg(WINDOW_ABOVE + 1)]));
    expect(mounted().length).toBeLessThan(WINDOW_ABOVE);
    expect(row(n)).toBe(before);
    expect(topOf(n)).toBeCloseTo(top);
  });
});

describe("rows that stay mounted", () => {
  const checklist = (n: number) => msg(n, { widget: { kind: "checklist", title: "Orders", items: [{ label: `Pack ${n}`, done: false }] } });

  it("keeps what a person did in a row after it leaves the view", () => {
    render(list([...range(1, 990), checklist(991), ...range(992, 1000)]));
    const box = screen.getByRole("checkbox") as HTMLInputElement;
    fireEvent.click(box);
    scrollTo(0);
    expect(row(990)).toBeNull();
    expect(screen.getByRole("checkbox")).toBe(box);
    expect(box.checked).toBe(true);
  });

  it("keeps the focused row and its neighbours, and lets them go when focus moves on", () => {
    render(
      <>
        {list([...range(1, 990), checklist(991), ...range(992, 1000)])}
        <button type="button">Elsewhere</button>
      </>,
    );
    const box = screen.getByRole("checkbox");
    act(() => box.focus());
    scrollTo(0);
    expect(document.activeElement).toBe(box);
    expect(row(990)).not.toBeNull();
    expect(row(992)).not.toBeNull();
    expect(row(980)).toBeNull();
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    expect(row(991)).toBeNull();
  });

  it("keeps all of a selection, so copying it misses nothing", () => {
    render(list(range(1, 300)));
    const selection = document.getSelection() as Selection;
    const changed = () => act(() => void document.dispatchEvent(new Event("selectionchange")));
    const select = (from: number, to: number) => {
      selection.setBaseAndExtent(row(from) as Node, 0, row(to) as Node, 1);
      changed();
    };
    select(295, 300);
    scrollTo(0);
    for (let n = 295; n <= 300; n++) expect(row(n)).not.toBeNull();
    expect(row(280)).toBeNull();
    select(1, 300);
    expect(mounted()).toHaveLength(300);
    selection.removeAllRanges();
    changed();
    expect(row(300)).toBeNull();
  });

  it("keeps a selection that ends in the running answer, also when a message in it changes id and when the answer lands", () => {
    const answering = streaming("half an answer");
    const messages = range(1, 300);
    const view = render(list(messages, answering));
    const run = log().querySelector("li[aria-busy=true] .grow") as Element;
    const selection = document.getSelection() as Selection;
    const changed = () => act(() => void document.dispatchEvent(new Event("selectionchange")));
    const first = row(295) as HTMLElement;
    selection.setBaseAndExtent(first, 0, run, 1);
    changed();
    scrollTo(0);
    const held = (...keys: string[]) => {
      for (const key of keys) expect(log().querySelector(`li[data-row="${key}"]`), key).not.toBeNull();
      expect(row(295)).toBe(first);
      expect(row(280)).toBeNull();
    };
    held("m296", "m297", "m298", "m299", "m300");
    // The server's id replaces the one a sent message had here.
    const renamed = messages.map((m) => (m.id === "m300" ? { ...m, id: "server" } : m));
    view.rerender(list(renamed, answering));
    held("m296", "m299", "server");
    const landed = [...renamed, msg(301, { author: { kind: "agent", name: "Agent" } })];
    view.rerender(list(landed));
    held("m296", "m299", "server", "m301");
    // The answer took its end of the selection with it, so that end is now in the log itself.
    changed();
    held("m296", "m299", "server");
    selection.removeAllRanges();
    changed();
    expect(row(295)).toBeNull();
  });

  it("keeps the rest of a selection whose first or last message goes away", () => {
    const messages = range(1, 300);
    const view = render(list(messages));
    document.getSelection()?.setBaseAndExtent(row(294) as Node, 0, row(299) as Node, 1);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
    scrollTo(0);
    view.rerender(list(messages.filter((m) => m.id !== "m294" && m.id !== "m299")));
    for (let n = 295; n <= 298; n++) expect(row(n)).not.toBeNull();
    expect(row(300)).toBeNull();
  });

  it("does not mount the log for a selection within how a run ended", () => {
    render(list(range(1, 300), { ...streaming(""), status: "failed", error: "No model" }));
    const alert = screen.getByRole("alert");
    document.getSelection()?.setBaseAndExtent(alert, 0, alert, 1);
    act(() => void document.dispatchEvent(new Event("selectionchange")));
    scrollTo(0);
    expect(row(299)).toBeNull();
  });

  it("keeps a message that was not sent, whose alert would be read again if it came back", () => {
    render(list([...range(1, 990), msg(991, { author: { kind: "me", name: "Duy" }, delivery: "failed" }), ...range(992, 1000)]));
    const alert = screen.getByRole("alert");
    scrollTo(0);
    expect(row(990)).toBeNull();
    expect(screen.getByRole("alert")).toBe(alert);
  });

  it("mounts every row for the browser's find in page, and not where there is none", () => {
    const view = render(list(range(1, 300)));
    scrollTo(log().scrollHeight * 0.5);
    const { n, top } = inView();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(mounted()).toHaveLength(300);
    expect(topOf(n)).toBeCloseTo(top);
    view.unmount();
    render(list(range(1, 300), null, "desktop"));
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(mounted().length).toBeLessThan(120);
  });
});
