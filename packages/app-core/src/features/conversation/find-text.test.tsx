// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { catalogSamples } from "../../screens/widgets/demo-samples";
import { excerpt, findHits, findQuery, nthAt, rangesIn } from "./find-text";
import { MessageItem } from "./message-item";
import type { ChatMessage, WidgetData } from "./types";

afterEach(cleanup);

const msg = (text: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "m1",
  author: { kind: "agent", name: "Agent" },
  text,
  ...over,
});

function row(m: ChatMessage): Element {
  render(
    <MemoryRouter>
      <RuntimeProvider
        runtime={{
          platform: "web",
          demo: false,
          transport: createFixtureTransport({}),
          capabilities: createCapabilities({ chat: "live" }),
          preferences: createPreferences(memoryStorage(), "en"),
          openExternal: () => {},
        }}
      >
        <ol>
          <MessageItem m={m} names={["Mai"]} handlers={{}} />
        </ol>
      </RuntimeProvider>
    </MemoryRouter>,
  );
  return document.querySelector("li.msg") as Element;
}

const inData = (m: ChatMessage, typed: string) => findHits([m], findQuery(typed))[0]?.count ?? 0;
const onScreen = (el: Element, typed: string) => rangesIn(el, findQuery(typed)).map(String);

describe("the text find looks in", () => {
  it("forgives case and Vietnamese marks, and marks the original letters", () => {
    const m = msg("Soạn BÁO GIÁ, rồi gửi báo giá cho Đức");
    const el = row(m);
    expect(inData(m, "bao gia")).toBe(2);
    expect(onScreen(el, "bao gia")).toEqual(["BÁO GIÁ", "báo giá"]);
    expect(onScreen(el, "duc")).toEqual(["Đức"]);
    // The query's marks are forgiven too, and so is space around and inside it.
    expect(inData(m, "  Báo   giá ")).toBe(2);
  });

  it("goes on from a spot at the match there, else the nearest before it, else the first", () => {
    const m = msg("ab ab xx ab");
    const at = (spot: number) => nthAt(m, findQuery("ab"), spot);
    expect(at(3)).toBe(1);
    expect(at(6)).toBe(1);
    expect(at(9)).toBe(2);
    expect(nthAt(m, findQuery("xx"), 0)).toBe(0);
  });

  it("marks letters written as a base and combining marks", () => {
    const m = msg("gửi báo giá".normalize("NFD"));
    expect(inData(m, "bao gia")).toBe(1);
    expect(onScreen(row(m), "bao gia")).toEqual(["báo giá".normalize("NFD")]);
  });

  it("matches across emphasis and a link's label, and never a link's target or a mark", () => {
    const m = msg("the **final** quote in [the *June* folder](https://example.com/secret) and `a*b`");
    const el = row(m);
    for (const [typed, shown] of [
      ["final quote", "final quote"],
      ["the june folder", "the June folder"],
      ["a*b", "a*b"],
    ] as const) {
      expect(inData(m, typed)).toBe(1);
      expect(onScreen(el, typed)).toEqual([shown]);
    }
    expect(inData(m, "secret")).toBe(0);
    expect(inData(m, "**")).toBe(0);
  });

  it("does not run a match from one paragraph, item or cell into the next", () => {
    const m = msg("red\n\nblue\n\n- one\n- two\n\n| a | b |\n|---|---|\n| c | d |");
    const el = row(m);
    for (const typed of ["red blue", "redblue", "one two", "a b", "cd"]) {
      expect([typed, inData(m, typed), onScreen(el, typed).length]).toEqual([typed, 0, 0]);
    }
  });

  it("finds a phrase over a line break", () => {
    const m = msg("last\nline");
    expect(inData(m, "last line")).toBe(1);
    expect(onScreen(row(m), "last line")).toHaveLength(1);
  });

  it.each([
    ["two spaces", "xin  chao", "xin  chao"],
    ["a no-break space and a space", "xin\u00a0 chao", "xin chao"],
    ["spaces that inline code ends and begins", "xin `bold ` chao", "bold chao"],
    ["an indented line of code", "```\nif ok:\n    run()\n```", "if ok:\n    run()"],
  ])("finds text over %s", (_, text, typed) => {
    const m = msg(text);
    expect(inData(m, typed)).toBe(1);
    const shown = onScreen(row(m), typed);
    expect(shown.map((s) => s.replace(/\s+/g, " "))).toEqual([typed.replace(/\s+/g, " ")]);
  });

  it("does not take one emoji for another", () => {
    const m = msg("done 🎉");
    expect(inData(m, "🎉")).toBe(1);
    expect(inData(m, "🎈")).toBe(0);
    expect(onScreen(row(m), "🎉")).toEqual(["🎉"]);
  });

  it("finds a file by its name, sent or shared", () => {
    const sent = msg("here", { author: { kind: "me", name: "Duy" }, fileNames: ["Báo cáo.pdf"] });
    expect(inData(sent, "bao cao")).toBe(1);
    expect(onScreen(row(sent), "bao cao")).toEqual(["Báo cáo"]);
    cleanup();
    const shared = msg("here", { attachments: [{ kind: "document", name: "quote.xlsx" }] });
    expect(inData(shared, "quote")).toBe(1);
    expect(onScreen(row(shared), "quote")).toEqual(["quote"]);
  });

  const task: WidgetData = {
    kind: "task",
    taskId: "t1",
    title: "Zeta plan",
    steps: [
      { label: "Zeta one", source: "Zeta sheet", status: "done" },
      { label: "Zeta wait", status: "waiting" },
      { label: "Zeta two", status: "pending" },
    ],
  };
  const compare: WidgetData = {
    kind: "compare",
    title: "Zeta stock",
    source: "Zeta app",
    legend: ["Zeta a", "Zeta b"],
    rows: [{ label: "Zeta row", a: 1, b: 2 }],
  };
  it.each([...catalogSamples(), task, compare].map((w) => [w.kind, w] as const))("counts what a %s card shows", (_, widget) => {
    const m = msg("", { widget });
    const el = row(m);
    const strings = JSON.stringify(widget).match(/[\p{L}]{3,}/gu) ?? [];
    const found = strings.filter((s) => inData(m, s) > 0);
    expect(found).not.toHaveLength(0);
    for (const s of found) expect([s, onScreen(el, s).length]).toEqual([s, inData(m, s)]);
  });

  it("quotes the words around each match, not only the first", () => {
    const filler = "word ".repeat(30);
    const m = msg(`Báo giá một ${filler}🎉 báo  giá hai ${filler}`, { attachments: [{ kind: "document", name: "bao gia.pdf" }] });
    const quote = (nth: number) => excerpt(m, findQuery("bao gia"), nth, 12);
    expect(quote(0)).toBe("Báo giá một word wo…");
    expect(quote(1)).toBe("…word word 🎉 báo giá hai word wo…");
    expect(quote(2)).toBe("bao gia.pdf");
    expect(quote(3)).toBe("");
  });

  it("numbers matches across messages", () => {
    const messages = [msg("a b a"), msg("c", { id: "m2" }), msg("a", { id: "m3" })];
    expect(findHits(messages, findQuery("a"))).toEqual([
      { id: "m1", index: 0, count: 2, before: 0 },
      { id: "m3", index: 2, count: 1, before: 2 },
    ]);
    expect(findHits(messages, findQuery("  "))).toEqual([]);
  });
});
