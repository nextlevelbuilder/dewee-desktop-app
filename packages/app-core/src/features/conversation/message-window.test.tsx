// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, RuntimeProvider } from "../../runtime";
import type { RunState } from "./chat-reducer";
import { FindButton, FindProvider } from "./find-in-conversation";
import { MessageList, type OlderMessages, WINDOW_ABOVE } from "./message-list";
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

function list(
  messages: ChatMessage[],
  run: RunState | null = null,
  platform: Platform = "web",
  around: (log: ReactNode) => ReactNode = (log) => log,
) {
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
      {around(
        <MessageList
          label="Messages"
          messages={messages}
          run={run}
          agentName="Agent"
          names={[]}
          handlers={handlers}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
        />,
      )}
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
  it("leaves room for the thumbnails of images an agent sent in rows not mounted yet", () => {
    // Each log's height with five files in its first message, far above the rows that mount.
    const height = (kind: "image" | "document") => {
      const files = Array.from({ length: 5 }, (_, i) => ({
        kind,
        name: `f${i}.${kind === "image" ? "png" : "pdf"}`,
        path: `/v1/files/${i}`,
      }));
      const first = msg(1, { author: { kind: "agent", name: "Agent" }, attachments: files });
      const view = render(list([first, ...range(2, 300)]));
      expect(row(1)).toBeNull();
      const tall = log().scrollHeight;
      view.unmount();
      return tall;
    };
    // Five fit on one line of a wide log, two on a phone's.
    expect(height("image") - height("document")).toBe(120);
    width = 390;
    expect(height("image") - height("document")).toBe(360);
  });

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

describe("find in a long conversation", () => {
  /** Matches far apart, nearly all in rows that are not mounted; m500 holds two. */
  const messages = range(1, 1000).map((m, i) =>
    [100, 900].includes(i + 1) ? { ...m, text: "Gửi báo giá" } : i + 1 === 500 ? { ...m, text: "Báo giá cũ, báo giá mới" } : m,
  );
  const page = (given = messages, platform: Platform = "web", available = true) =>
    list(given, null, platform, (shown) => (
      <FindProvider available={available}>
        <FindButton />
        {shown}
        <textarea aria-label="Message" />
      </FindProvider>
    ));
  const bar = () => document.querySelector("search");
  const opener = () => screen.getByRole("button", { name: "Find in this conversation" });
  const box = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find in this conversation" });
  const open = () => fireEvent.click(opener());
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const key = (name: string, init = {}) => fireEvent.keyDown(box(), { key: name, ...init });
  const said = () => bar()?.querySelector('[role="status"]')?.textContent;
  /** The message the reader was taken to, which must be mounted and in view. */
  const at = () => {
    const li = log().querySelector<HTMLElement>('li[aria-current="true"]');
    if (!li) return null;
    const { top, bottom } = li.getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(0);
    expect(bottom).toBeLessThanOrEqual(VIEW);
    return li.dataset.row;
  };

  it("counts every loaded match and reaches the ones that are not mounted, both ways and around", () => {
    render(page());
    expect(row(900)).toBeNull();
    open();
    expect(document.activeElement).toBe(box());
    type("bao gia");
    // The newest first: a conversation is searched back from where the reader is.
    expect(at()).toBe("m900");
    expect(said()).toBe("Match 4 of 4. Mai: Gửi báo giá");
    const seen = [];
    for (let i = 0; i < 4; i++) {
      key("Enter");
      seen.push(`${at()} ${/Match \d/.exec(said() ?? "")?.[0]}`);
    }
    expect(seen).toEqual(["m500 Match 3", "m500 Match 2", "m100 Match 1", "m900 Match 4"]);
    key("Enter", { shiftKey: true });
    expect(at()).toBe("m100");
    fireEvent.click(screen.getByRole("button", { name: /^Later match/ }));
    expect(at()).toBe("m500");
    fireEvent.click(screen.getByRole("button", { name: /^Earlier match/ }));
    expect(at()).toBe("m100");
    // Still a windowed list, however far find went.
    expect(mounted().length).toBeLessThan(80);
  });

  it("keeps the reader at the match when it closes, with the keyboard in the log", () => {
    render(page());
    open();
    type("bao gia");
    key("Enter");
    const top = topOf(500);
    expect(fireEvent.keyDown(box(), { key: "Escape" })).toBe(false);
    expect(bar()).toBeNull();
    layoutChanged();
    expect(topOf(500)).toBeCloseTo(top as number);
    expect(document.activeElement).toBe(log());
    expect(log().querySelector("[aria-current]")).toBeNull();
    // And the way back to the newest message is offered.
    fireEvent.click(screen.getByRole("button", { name: /Jump to latest/ }));
    expect(fromEnd()).toBe(0);
  });

  it("leaves the reader where they were when nothing was found", () => {
    render(page());
    scrollTo(20_000);
    const before = inView();
    open();
    type("zzz");
    expect(said()).toBe("No matches in the loaded messages");
    key("Enter");
    key("Escape");
    layoutChanged();
    expect(topOf(before.n)).toBeCloseTo(before.top);
    expect(document.activeElement).toBe(opener());
  });

  it("closes to its button when what had the keyboard can no longer take it", () => {
    render(page(messages, "desktop"));
    // The screen's frame after a navigation: focusable only until the page is pressed.
    const frame = document.body.appendChild(document.createElement("div"));
    frame.tabIndex = -1;
    frame.focus();
    fireEvent.keyDown(frame, { key: "f", ctrlKey: true });
    expect(document.activeElement).toBe(box());
    frame.removeAttribute("tabindex");
    key("Escape");
    expect(document.activeElement).toBe(opener());
    frame.remove();
  });

  /** Types letter by letter, as a person does. */
  const typeOut = (text: string) => {
    const from = box().value;
    for (let i = 1; i <= text.length; i++) type(from + text.slice(0, i));
  };

  it.each([
    ["whose first letters are found elsewhere", () => typeOut("bao z")],
    [
      "that is cleared",
      () => {
        typeOut("bao");
        type("");
      },
    ],
  ])("brings the reader back after a search %s", (_, search) => {
    render(page());
    scrollTo(28_000);
    const before = inView();
    open();
    type("b");
    // It did go somewhere far, so there is a place to lose.
    expect(row(before.n)).toBeNull();
    search();
    key("Escape");
    layoutChanged();
    expect(topOf(before.n)).toBeCloseTo(before.top);
  });

  it("brings a reader at the end back to it, with what arrived meanwhile", () => {
    const { rerender } = render(page());
    open();
    type("bao");
    rerender(page([...messages, msg(1001), msg(1002), msg(1003)]));
    expect(row(1003)).toBeNull();
    typeOut(" z");
    expect(fromEnd()).toBe(0);
    expect(row(1003)).not.toBeNull();
    expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
  });

  it("brings a reader just above the end back to the pixel", () => {
    render(page());
    scrollTo(log().scrollHeight - VIEW - 60);
    expect(fromEnd()).toBe(60);
    open();
    typeOut("bao z");
    expect(fromEnd()).toBe(60);
  });

  it("searches each longer query from the reader's place, not from a shorter one's match", () => {
    const given = messages.map((m, i) => (i + 1 === 300 ? { ...m, text: "Báo cáo" } : m));
    render(page(given));
    open();
    scrollTo(20_000);
    typeOut("bao g");
    expect(at()).toBe("m100");
    type("bao");
    expect(at()).toBe("m300");
  });

  it("takes a step or a scroll as the reader's new place", () => {
    render(page());
    open();
    typeOut("bao");
    key("Enter");
    const top = topOf(500);
    typeOut(" z");
    expect(topOf(500)).toBeCloseTo(top as number);
    type("bao");
    expect(at()).toBe("m500");
    scrollTo(20_000);
    const before = inView();
    typeOut(" z");
    expect(topOf(before.n)).toBeCloseTo(before.top);
  });

  it("announces the words around the match itself, not the message's first one", () => {
    const text = `Báo giá cũ ${"word ".repeat(30)}báo giá mới`;
    render(page(messages.map((m) => (m.id === "m500" ? { ...m, text } : m))));
    open();
    type("bao gia");
    key("Enter");
    expect(said()).toMatch(/^Match 3 of 4\. Mai: ….*báo giá mới$/);
    key("Enter");
    expect(said()).toMatch(/^Match 2 of 4\. Mai: Báo giá cũ .*…$/);
  });

  it("stays at the match the reader stepped to while its query grows, shrinks or changes", () => {
    const text = `Báo cáo, báo giá một, báo giá hai, ${"word ".repeat(30)}báo giá ba`;
    render(page(messages.map((m) => (m.id === "m500" ? { ...m, text } : m))));
    open();
    type("bao gia");
    for (let i = 0; i < 3; i++) key("Enter");
    expect(at()).toBe("m500");
    expect(said()).toMatch(/^Match 2 of 5\./);
    type("bao gia m");
    expect(said()).toMatch(/^Match 1 of 1\./);
    type("bao");
    expect(said()).toMatch(/^Match 3 of 6\./);
    // Nothing at that match any more: the nearest before it in the message, or else after it.
    type("bao c");
    expect(said()).toMatch(/^Match 1 of 1\./);
    type("bao gia h");
    expect(said()).toMatch(/^Match 1 of 1\./);
    expect(at()).toBe("m500");
    type("bao gia");
    expect(said()).toMatch(/^Match 2 of 5\./);
  });

  const jump = () => screen.queryByRole("button", { name: /Jump to latest/ });

  it("offers the way to the latest message after a failed search only if it was offered before", () => {
    render(page());
    scrollTo(20_000);
    expect(jump()).toBeNull();
    open();
    type("bao");
    expect(jump()).not.toBeNull();
    type("bao z");
    expect(jump()).toBeNull();
    // A match they stepped to is a place away from the end, and offers it again there.
    type("bao");
    key("Enter");
    type("bao z");
    expect(jump()).not.toBeNull();
  });

  it("still offers it after a failed search when a message arrived meanwhile", () => {
    const { rerender } = render(page());
    scrollTo(20_000);
    open();
    type("bao");
    rerender(page([...messages, msg(1001)]));
    type("bao z");
    expect(jump()).not.toBeNull();
  });

  it("stays at its match while messages arrive before and after it", () => {
    const { rerender } = render(page());
    open();
    type("bao gia");
    key("Enter");
    const top = topOf(500);
    rerender(page([msg(0, { text: "báo giá đầu" }), ...messages, msg(1001, { text: "báo giá cuối" })]));
    expect(at()).toBe("m500");
    expect(topOf(500)).toBeCloseTo(top as number);
    expect(said()).toMatch(/^Match 4 of 6\./);
  });

  it("searches back from the reader's place, not from the end", () => {
    render(page());
    scrollTo(20_000);
    expect(inView().n).toBeLessThan(500);
    open();
    type("bao gia");
    expect(at()).toBe("m100");
  });

  it("leaves keys that confirm a composition alone", () => {
    render(page());
    open();
    type("bao gia");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Escape", isComposing: true });
    // WebKit marks the key that ends a composition only with code 229.
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(box(), { key: "Escape", keyCode: 229 });
    expect(at()).toBe("m900");
  });

  it("says that only loaded messages are searched", () => {
    render(page());
    open();
    expect(bar()?.textContent).toContain("Only messages loaded here are searched.");
  });

  it("points to earlier messages that are not loaded", () => {
    const older: OlderMessages = { loading: false, failed: false, load: () => {} };
    render(
      list(messages, null, "web", (shown) => (
        <FindProvider available>
          <FindButton />
          {cloneElement(shown as ReactElement<{ older: OlderMessages }>, { older })}
        </FindProvider>
      )),
    );
    open();
    expect(bar()?.textContent).toContain("load earlier messages at the top");
  });

  it("does not take the browser's own find key", () => {
    render(page());
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(true);
    expect(bar()).toBeNull();
  });

  describe("with Ctrl/Cmd+F in the desktop app", () => {
    /** Returns whether the key was left to others. */
    const press = (init = {}, on: Element | Window = document.activeElement ?? window) =>
      fireEvent.keyDown(on, { key: "f", ctrlKey: true, ...init });

    it("opens find, and closing it goes back to the message being written", () => {
      render(page(messages, "desktop"));
      const composer = screen.getByRole("textbox", { name: "Message" });
      composer.focus();
      expect(press()).toBe(false);
      expect(document.activeElement).toBe(box());
      key("Escape");
      expect(bar()).toBeNull();
      expect(document.activeElement).toBe(composer);
      // Opened with the button, it goes back to the button.
      open();
      key("Escape");
      expect(document.activeElement).toBe(opener());
    });

    it("goes back to the field with its text selected when find is already open", () => {
      render(page(messages, "desktop"));
      press();
      type("bao gia");
      expect(at()).toBe("m900");
      screen.getByRole("textbox", { name: "Message" }).focus();
      expect(press()).toBe(false);
      expect(document.activeElement).toBe(box());
      expect([box().selectionStart, box().selectionEnd]).toEqual([0, 7]);
      expect(at()).toBe("m900");
    });

    it("stands aside for a dialog, an input method, Shift, a key already handled and a log with nothing to search", () => {
      const { rerender } = render(page(messages, "desktop"));
      const dialog = document.body.appendChild(document.createElement("div"));
      dialog.setAttribute("aria-modal", "true");
      expect(press()).toBe(true);
      dialog.remove();
      expect(press({ isComposing: true })).toBe(true);
      expect(press({ shiftKey: true })).toBe(true);
      const handle = (e: Event) => e.preventDefault();
      document.addEventListener("keydown", handle);
      press();
      document.removeEventListener("keydown", handle);
      expect(bar()).toBeNull();
      rerender(page(messages, "desktop", false));
      expect(press()).toBe(true);
      expect(bar()).toBeNull();
    });

    it("goes back to the button when nothing had focus, or what had it is gone", () => {
      render(page(messages, "desktop"));
      press({}, window);
      key("Escape");
      expect(document.activeElement).toBe(opener());
      const gone = document.body.appendChild(document.createElement("button"));
      gone.focus();
      press();
      gone.remove();
      key("Escape");
      expect(document.activeElement).toBe(opener());
    });

    it("keeps the key while find is open, even once there is nothing left to search", () => {
      const { rerender } = render(page(messages, "desktop"));
      press();
      rerender(page(messages, "desktop", false));
      screen.getByRole("textbox", { name: "Message" }).focus();
      expect(press()).toBe(false);
      expect(document.activeElement).toBe(box());
    });

    it("names the key on the button there, and not in a browser", () => {
      const { unmount } = render(page(messages, "desktop"));
      expect(opener().title).toBe("Find in this conversation (Ctrl+F)");
      expect(opener().getAttribute("aria-keyshortcuts")).toBe("Control+F");
      unmount();
      render(page());
      expect(opener().title).toBe("Find in this conversation");
      expect(opener().hasAttribute("aria-keyshortcuts")).toBe(false);
    });
  });

  it("starts afresh the next time", () => {
    render(page());
    open();
    type("bao gia");
    key("Escape");
    open();
    expect(box().value).toBe("");
    expect(said()).toBe("");
  });
});
