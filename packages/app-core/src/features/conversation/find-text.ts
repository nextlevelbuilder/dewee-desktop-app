import { fold } from "../../screens/search/match";
import { shownText } from "./markdown-text";
import { sentFiles } from "./sent-files";
import type { ChatMessage, WidgetData } from "./types";

/** Separates the texts of one message, so that no match runs from one into the next. */
const BREAK = "\n";

/** Any run of white space, a line break and its indentation too, is the same as one space. */
const spaced = (text: string) => text.replace(/\s+/g, " ");
/** Folded for matching: case and Vietnamese marks forgiven. */
const folded = (text: string) => fold(spaced(text));

/** What a person typed, ready to look for; empty when there is nothing to find. */
export const findQuery = (typed: string) => folded(typed.trim());

/**
 * The words of a card that came with the message, in the order it shows them. What a card reads
 * elsewhere (an approval's record, an app's name) or a person types into it is not in the message.
 */
export function widgetText(w: WidgetData): string[] {
  switch (w.kind) {
    case "task":
      return [w.title, ...w.steps.map((s) => (s.source ? `${s.label} · ${s.source}` : s.label))];
    case "approval":
      return [];
    case "compare":
      return [w.title, ...w.rows.map((r) => r.label), ...w.legend, w.source];
    case "miniapp":
      return [w.page, w.summary, w.detail];
    case "table":
      return [w.title, ...w.rows.flatMap((r) => [r.label, r.value]), w.footer ?? ""];
    case "form":
      return [w.title, ...w.fields.map((f) => f.label)];
    case "checklist":
      return [w.title, ...w.items.map((i) => i.label)];
    case "board":
      return [w.title, ...w.columns.flatMap((c) => [c.title, ...c.cards])];
    case "file":
      return [w.name];
    case "status":
      return [w.title, ...w.items.map((i) => `${i.label} · ${i.detail}`)];
    default:
      return [w.title];
  }
}

/** The texts a message shows: its own, its files' names and its card's words. */
function partsOf(m: ChatMessage): string[] {
  // A delivered file its text links is shown once, by the link.
  const files = m.author.kind === "agent" ? (m.attachments ?? []).filter((a) => !a.path || !m.text.includes(a.path)) : sentFiles(m);
  return [...shownText(m.text), ...files.map((f) => f.name), ...(m.widget ? widgetText(m.widget) : [])];
}

/** Messages are never changed in place, so each is read once however often the query changes. */
const texts = new WeakMap<ChatMessage, string>();
function textOf(m: ChatMessage): string {
  let text = texts.get(m);
  if (text === undefined) {
    text = partsOf(m).map(folded).join(BREAK);
    texts.set(m, text);
  }
  return text;
}

/** Where `query` starts in `text`, both folded; matches do not overlap. */
function starts(text: string, query: string): number[] {
  const at: number[] = [];
  if (query) for (let i = text.indexOf(query); i !== -1; i = text.indexOf(query, i + query.length)) at.push(i);
  return at;
}

/** A message with matches. */
export interface Hit {
  id: string;
  /** Its place among the messages. */
  index: number;
  count: number;
  /** Matches in the messages before it. */
  before: number;
}

/** The messages that hold the query (`findQuery`), in order. */
export function findHits(messages: readonly ChatMessage[], query: string): Hit[] {
  const hits: Hit[] = [];
  let before = 0;
  if (query)
    messages.forEach((m, index) => {
      const count = starts(textOf(m), query).length;
      if (count) hits.push({ id: m.id, index, count, before });
      before += count;
    });
  return hits;
}

/** Where in its message's text the `nth` match of the query (`findQuery`) starts. */
export const startOf = (m: ChatMessage, query: string, nth: number): number | undefined => starts(textOf(m), query)[nth];

/** Which match of the query starts at `spot`, or else the nearest before it, or else the first. */
export const nthAt = (m: ChatMessage, query: string, spot: number): number =>
  Math.max(
    0,
    starts(textOf(m), query).findLastIndex((at) => at <= spot),
  );

/** The words around a message's `nth` match of the query (`findQuery`), as written; empty without one. */
export function excerpt(m: ChatMessage, query: string, nth: number, radius = 40): string {
  let left = nth;
  for (const part of partsOf(m)) {
    const found = starts(folded(part), query);
    const at = found[left];
    if (at === undefined) {
      left -= found.length;
      continue;
    }
    // Folding keeps one character for each character of the NFC text.
    const chars = [...spaced(part).normalize("NFC")];
    const from = Math.max(0, at - radius);
    const to = at + query.length + radius;
    return `${from > 0 ? "…" : ""}${chars.slice(from, to).join("").trim()}${to < chars.length ? "…" : ""}`;
  }
  return "";
}

/** The parts of a message row whose text `textOf` reads, and what in them it does not. */
const READ = ".md, .cv-msg-files, .cv-shared, .widget";
const UNREAD = ".sr, [data-find=off], [role=status], .md-codebar, .trust, .chip, .app-ic, button:not(.md-file)";
const TEXT_BLOCK = "p, li, td, th, pre, bdi, div, section, label, b.grow, .row > span, .card";

/** The matches in a row as it is on screen, in order. */
export function rangesIn(row: Element, query: string): Range[] {
  const ranges: Range[] = [];
  if (!query) return ranges;
  let block: Element | null = null;
  let text = "";
  /** For each folded character, the text it stands for. */
  let from: { node: Text; start: number; end: number }[] = [];
  const flush = () => {
    for (const i of starts(text, query)) {
      const first = from[i] as (typeof from)[number];
      const last = from[i + query.length - 1] as (typeof from)[number];
      const range = document.createRange();
      range.setStart(first.node, first.start);
      range.setEnd(last.node, last.end);
      ranges.push(range);
    }
    text = "";
    from = [];
  };
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!parent?.closest(READ) || parent.closest(UNREAD)) continue;
    const own = parent.closest(TEXT_BLOCK);
    if (own !== block) flush();
    block = own;
    // A letter and its marks may be written as several characters; they fold together.
    for (const letter of node.data.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
      const chars = folded(letter[0]);
      if (chars === " " && text.endsWith(" ")) continue;
      text += chars;
      for (let i = 0; i < chars.length; i++) from.push({ node, start: letter.index, end: letter.index + letter[0].length });
    }
  }
  flush();
  return ranges;
}
