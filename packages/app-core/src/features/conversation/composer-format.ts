import { closesFence, type Fence, fenceStart, HEADING, INLINE, marker, QUOTE, RULE, safeHref, TASK } from "./markdown-text";

/**
 * The composer's format commands: each turns a text and its selection into one replacement.
 * They write only what `MarkdownText` shows. The line and inline grammar is the renderer's own,
 * and an inline mark is checked against it before it is offered, so a command that cannot be
 * shown (bold inside a code block, a link over two lines) returns null instead of stray marks.
 */

export type InlineFormat = "bold" | "italic" | "strike" | "code" | "link";
export type Format = InlineFormat | "quote" | "bullets" | "numbers" | "codeblock";

/** Replace `from`..`to` with `text`, then select `start`..`end`. */
export interface FormatEdit {
  from: number;
  to: number;
  text: string;
  start: number;
  end: number;
}

interface Region {
  open: number;
  /** The last line of the block: its closing fence, or its last code line while it has none. */
  last: number;
  closed: boolean;
}

interface Line {
  start: number;
  text: string;
  /** Length of the leading quote marks. */
  quote: number;
  /** Where the line's own text starts, after quote, list, task and heading marks. */
  body: number;
  /** The fenced code block the line belongs to, its fences included. */
  region: Region | null;
}

interface Span {
  format: InlineFormat;
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

type Range = readonly [start: number, end: number];

const QUOTE_MARK = /^\s*>\s?/;
const TASK_MARK = /^\[[ xX]\]\s+/;
const WORD = /[\p{L}\p{M}\p{N}_]/u;
/** Stands in for what is typed next at a bare caret, so an empty pair of marks reads as a span. */
const NEXT = "x";

/** Lengths of a line's quote marks, of all its block marks, and of those with a heading's. */
function marksOf(text: string): { quote: number; block: number; body: number } {
  let quote = 0;
  while (QUOTE.test(text.slice(quote))) quote += QUOTE_MARK.exec(text.slice(quote))?.[0].length ?? 1;
  let block = quote;
  for (;;) {
    const rest = text.slice(block);
    const m = RULE.test(rest) ? null : marker(rest);
    if (!m) break;
    block = text.length - m.text.length;
    if (TASK.test(m.text)) block += TASK_MARK.exec(m.text)?.[0].length ?? 0;
  }
  const h = HEADING.exec(text.slice(block));
  return { quote, block, body: h ? text.length - (h[2] ?? "").length : block };
}

function readLines(value: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  let open: { fence: Fence; region: Region; quoted: boolean } | null = null;
  for (const [i, text] of value.split("\n").entries()) {
    const { quote, block, body } = marksOf(text);
    // A quote ends at the first line without its mark, and so does code inside it.
    if (open?.quoted && quote === 0) open = null;
    const line: Line = { start: at, text, quote, body, region: null };
    if (open) {
      line.region = open.region;
      open.region.last = i;
      if (closesFence(text.slice(open.quoted ? quote : 0), open.fence)) {
        open.region.closed = true;
        open = null;
      }
    } else {
      const fence = fenceStart(text.slice(block));
      if (fence) {
        line.region = { open: i, last: i, closed: false };
        open = { fence, region: line.region, quoted: quote > 0 };
      }
    }
    lines.push(line);
    at += text.length + 1;
  }
  return lines;
}

/** The inline marks in one line, outer before inner, as `Inline` renders them. */
function spansOf(text: string): Span[] {
  const out: Span[] = [];
  const walk = (s: string, base: number, depth: number) => {
    let rest = s;
    let at = base;
    while (rest && depth < 4) {
      const m = INLINE.exec(rest);
      if (!m) return;
      const start = at + m.index;
      const end = start + m[0].length;
      const add = (format: InlineFormat, mark: number, inner: string, deeper = true) => {
        out.push({ format, start, end, innerStart: start + mark, innerEnd: start + mark + inner.length });
        if (deeper) walk(inner, start + mark, depth + 1);
      };
      if (m[1]) add("code", m[1].length, m[2] ?? "", false);
      else if (m[4] !== undefined) add("link", m[0].startsWith("!") ? 2 : 1, m[3] ?? "");
      else if (m[5] ?? m[6]) add("bold", 2, (m[5] ?? m[6]) as string);
      else if (m[7]) add("strike", 2, m[7]);
      else if (!m[10]) add("italic", 1, (m[8] ?? m[9]) as string);
      rest = rest.slice(m.index + m[0].length);
      at = end;
    }
  };
  walk(text, 0, 0);
  return out;
}

/** The innermost span of `format` that holds the whole range, its marks included. */
const holding = (spans: readonly Span[], format: InlineFormat, [a, b]: Range) =>
  spans.findLast((s) => s.format === format && a >= s.start && b <= s.end);

/** The range grown until no span is cut in half, and code and link targets are taken whole. */
function widen(spans: readonly Span[], [from, to]: Range): Range {
  let a = from;
  let b = to;
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of spans) {
      const apart = b <= s.start || a >= s.end;
      const around = a <= s.start && b >= s.end;
      const inside = s.format !== "code" && a >= s.innerStart && b <= s.innerEnd;
      if (apart || around || inside) continue;
      a = Math.min(a, s.start);
      b = Math.max(b, s.end);
      grew = true;
    }
  }
  return [a, b];
}

/** `text` without the given ranges, and where a position in it ends up. */
function cut(text: string, ranges: readonly Range[]) {
  const sorted = [...ranges].sort((x, y) => x[0] - y[0]);
  let out = "";
  let at = 0;
  for (const [a, b] of sorted) {
    out += text.slice(at, a);
    at = b;
  }
  const move = (p: number) => p - sorted.reduce((n, [a, b]) => n + Math.max(0, Math.min(p, b) - a), 0);
  return { text: out + text.slice(at), move };
}

const marks = (s: Span): Range[] => [
  [s.start, s.innerStart],
  [s.innerEnd, s.end],
];

const PAIRS: Record<Exclude<InlineFormat, "code" | "link">, readonly string[]> = {
  bold: ["**", "__"],
  italic: ["*", "_"],
  strike: ["~~"],
};

/** Every way to write `content` in a format, the usual one first. */
function writings(format: InlineFormat, content: string): (readonly [open: string, content: string, close: string])[] {
  if (format === "link") return [["[", content, "](https://a.b)"]];
  if (format !== "code") return PAIRS[format].map((m) => [m, content, m] as const);
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return [[ticks + pad, content, pad + ticks]];
}

interface Rewrite {
  text: string;
  start: number;
  end: number;
}

/** The line with `range` in the format, and where that text is now; null when no writing would show it. */
function wrap(text: string, spans: readonly Span[], format: InlineFormat, range: Range): (Rewrite & { open: number }) | null {
  const [a, b] = widen(spans, range);
  const same = spans.filter((s) => s.format === format && s.start >= a && s.end <= b).flatMap(marks);
  const content = cut(
    text.slice(a, b),
    same.map(([x, y]) => [x - a, y - a] as const),
  ).text;
  const others = (all: readonly Span[]) => all.filter((s) => s.format !== format).length;
  for (const [open, inner, close] of writings(format, content)) {
    const next = text.slice(0, a) + open + inner + close + text.slice(b);
    const end = a + open.length + inner.length + close.length;
    const shown = spansOf(next);
    if (!shown.some((s) => s.format === format && s.start === a && s.end === end)) continue;
    // Marks that run together could also break a format already there. (Code shows its marks as typed.)
    if (format !== "code" && others(shown) !== others(spans)) continue;
    return { text: next, start: a + open.length, end: a + open.length + inner.length, open: open.length };
  }
  return null;
}

interface Segment {
  line: Line;
  /** The line's text after its block marks; `range` and `spans` count from its start. */
  body: string;
  range: Range;
  spans: Span[];
}

/** The selected text of each line outside code blocks, without block marks and outer spaces. */
function segmentsOf(lines: readonly Line[], start: number, end: number): Segment[] {
  const out: Segment[] = [];
  for (const line of lines) {
    const at = line.start + line.body;
    const stop = line.start + line.text.length;
    if (line.region || stop <= start || at >= end) continue;
    const body = line.text.slice(line.body);
    const a = Math.max(0, start - at);
    const picked = body.slice(a, Math.max(a, end - at));
    const lead = picked.length - picked.trimStart().length;
    if (picked.trim()) out.push({ line, body, range: [a + lead, a + picked.trimEnd().length], spans: spansOf(body) });
  }
  return out;
}

/** One line of the text, rewritten after its block marks. */
function lineEdit(line: Line, r: Rewrite): FormatEdit {
  const at = line.start + line.body;
  return { from: at, to: line.start + line.text.length, text: r.text, start: at + r.start, end: at + r.end };
}

/** A link's address, as `[label](address)` holds it. */
const addressOf = (body: string, s: Span) => body.slice(s.innerEnd + 2, s.end - 1);

function unwrap(body: string, span: Span, [a, b]: Range): Rewrite {
  // A link without a label shows its address, so that is the text it leaves.
  if (span.format === "link" && span.innerStart === span.innerEnd) {
    const address = addressOf(body, span);
    return { text: body.slice(0, span.start) + address + body.slice(span.end), start: span.start, end: span.start + address.length };
  }
  const next = cut(body, marks(span));
  return { text: next.text, start: next.move(a), end: next.move(b) };
}

/** Link text around a selection: the caret goes where the address is missing, or the label is. */
function linkEdit({ line, body, range, spans }: Segment): FormatEdit | null {
  const picked = body.slice(...range);
  if (!/\s/.test(picked) && safeHref(picked) && spansOf(`[](${picked})`)[0]?.end === picked.length + 4) {
    const text = `${body.slice(0, range[0])}[](${picked})${body.slice(range[1])}`;
    return lineEdit(line, { text, start: range[0] + 1, end: range[0] + 1 });
  }
  const made = wrap(body, spans, "link", range);
  if (!made) return null;
  const text = made.text.slice(0, made.end) + made.text.slice(made.end).replace("](https://a.b)", "]()");
  return lineEdit(line, { text, start: made.end + 2, end: made.end + 2 });
}

/** A format at a bare caret: leaves or removes the one it is in, formats the word it is in, or opens an empty pair. */
function caretEdit(value: string, format: InlineFormat, caret: number): FormatEdit | null {
  const typed = value.slice(0, caret) + NEXT + value.slice(caret);
  const seg = segmentsOf(readLines(typed), caret, caret + 1)[0];
  if (!seg) return null;
  const { line, body, range, spans } = seg;
  const [at] = range;
  /** The same edit without the stand-in letter, whose place is the caret. */
  const untyped = (r: Rewrite): FormatEdit => {
    const e = lineEdit(line, { ...r, text: r.text.slice(0, r.start) + r.text.slice(r.start + 1), end: r.start });
    return { ...e, to: e.to - 1 };
  };
  const inside = holding(spans, format, range);
  if (inside) {
    if (format === "link" && inside.innerEnd - inside.innerStart === 1 && inside.innerStart === at) {
      const address = addressOf(body, inside);
      const text = body.slice(0, inside.start) + address + body.slice(inside.end);
      const e = lineEdit(line, { text, start: inside.start, end: inside.start + address.length });
      return { ...e, to: e.to - 1 };
    }
    if (format === "link" && at >= inside.innerEnd) {
      // In the address: the link goes, and the caret stays after its label.
      const text = body.slice(0, inside.start) + body.slice(inside.innerStart, inside.innerEnd) + body.slice(inside.end);
      const p = inside.start + inside.innerEnd - inside.innerStart;
      const e = lineEdit(line, { text, start: p, end: p });
      return { ...e, to: e.to - 1 };
    }
    // At the end of formatted text, the same command goes on in plain text after it.
    if (format !== "link" && inside.innerEnd === at + 1 && inside.innerStart < at) {
      const after = caret + inside.end - inside.innerEnd;
      return { from: after, to: after, text: "", start: after, end: after };
    }
    return untyped(unwrap(body, inside, range));
  }
  if (WORD.test(value[caret - 1] ?? "") && WORD.test(value[caret] ?? "")) {
    let a = caret;
    let b = caret;
    while (WORD.test(value[a - 1] ?? "")) a--;
    while (WORD.test(value[b] ?? "")) b++;
    const word = segmentsOf(readLines(value), a, b)[0];
    if (!word) return null;
    if (format === "link") return linkEdit(word);
    const made = wrap(word.body, word.spans, format, word.range);
    if (!made) return null;
    return { ...lineEdit(word.line, made), start: caret + made.open, end: caret + made.open };
  }
  if (format === "link") {
    const text = `${body.slice(0, at)}[]()${body.slice(at + 1)}`;
    const e = lineEdit(line, { text, start: at + 1, end: at + 1 });
    return { ...e, to: e.to - 1 };
  }
  const made = wrap(body, spans, format, range);
  if (!made) return null;
  // Taken around a whole span (code, a link's address), the marks have text to hold already.
  if (made.end - made.start > 1) return null;
  return untyped(made);
}

/** The first and last line a selection touches; one that only reaches a line's start leaves it out. */
function lineRange(lines: readonly Line[], start: number, end: number): Range {
  const last = lines.findLastIndex((l) => l.start <= end);
  const first = lines.findLastIndex((l) => l.start <= start);
  return [first, last > first && lines[last]?.start === end ? last - 1 : last];
}

/** Whole lines rewritten: a caret keeps its place in its line, a selection covers what it became. */
function linesEdit(picked: readonly Line[], next: readonly string[], start: number, end: number): FormatEdit {
  const first = picked[0] as Line;
  const last = picked[picked.length - 1] as Line;
  const text = next.join("\n");
  const to = last.start + last.text.length;
  if (start !== end) return { from: first.start, to, text, start: first.start, end: first.start + text.length };
  const caret = first.start + Math.max(0, text.length - (to - start));
  return { from: first.start, to, text, start: caret, end: caret };
}

const isBlank = (l: Line) => !l.text.slice(l.quote).trim();
/** The lines a list command acts on: those with text, or the caret's own when none has any. */
const listed = (picked: readonly Line[]) => {
  const full = picked.filter((l) => !isBlank(l));
  return full.length ? full : picked.slice(0, 1);
};
const isListed = (l: Line, ordered: boolean) => marker(l.text.slice(l.quote))?.ordered === ordered;

function listEdit(picked: readonly Line[], ordered: boolean, start: number, end: number): FormatEdit | null {
  if (picked.some((l) => l.region)) return null;
  const targets = new Set(listed(picked));
  const off = [...targets].every((l) => isListed(l, ordered));
  // Items count on per indentation; an outer item starts the count of those under it again.
  const counts = new Map<number, number>();
  const next = picked.map((l) => {
    if (!targets.has(l)) return l.text;
    const rest = l.text.slice(l.quote);
    const lead = /^\s*/.exec(rest)?.[0] ?? "";
    const text = marker(rest)?.text ?? rest.slice(lead.length);
    const head = l.text.slice(0, l.quote) + lead;
    if (off) return head + text.replace(TASK_MARK, "");
    if (!ordered) return `${head}- ${text}`;
    for (const depth of counts.keys()) if (depth > lead.length) counts.delete(depth);
    const n = (counts.get(lead.length) ?? 0) + 1;
    counts.set(lead.length, n);
    return `${head}${n}. ${text}`;
  });
  return linesEdit(picked, next, start, end);
}

/** Whether a selection of lines cuts a code block in two. */
const cutsCode = (picked: readonly Line[], first: number, last: number) =>
  picked.some((l) => l.region && (l.region.open < first || l.region.last > last));

function quoteEdit(picked: readonly Line[], first: number, last: number, start: number, end: number): FormatEdit | null {
  if (picked.every((l) => l.quote > 0)) {
    return linesEdit(
      picked,
      picked.map((l) => l.text.replace(QUOTE_MARK, "")),
      start,
      end,
    );
  }
  if (cutsCode(picked, first, last)) return null;
  return linesEdit(
    picked,
    picked.map((l) => (l.text || picked.length === 1 ? `> ${l.text}` : ">")),
    start,
    end,
  );
}

function codeBlockEdit(lines: readonly Line[], first: number, last: number, start: number, end: number): FormatEdit | null {
  const picked = lines.slice(first, last + 1);
  const region = lines[first]?.region;
  if (region && region === lines[last]?.region) {
    const all = lines.slice(region.open, region.last + 1);
    const open = all[0] as Line;
    // Its opening fence shares a line with a list mark: taking the line would take the item.
    if (fenceStart(open.text.slice(open.quote)) === null) return null;
    const body = all.slice(1, region.closed ? -1 : undefined);
    const text = body.map((l) => l.text).join("\n");
    const lastLine = all[all.length - 1] as Line;
    const inner = open.start + open.text.length + 1;
    const move = (p: number) => open.start + Math.min(text.length, Math.max(0, p - inner));
    return { from: open.start, to: lastLine.start + lastLine.text.length, text, start: move(start), end: move(end) };
  }
  if (cutsCode(picked, first, last)) return null;
  const from = (picked[0] as Line).start;
  const text = picked.map((l) => l.text).join("\n");
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const inner = from + fence.length + 1;
  const caret = start + fence.length + 1;
  return {
    from,
    to: from + text.length,
    text: `${fence}\n${text}\n${fence}`,
    start: start === end ? caret : inner,
    end: start === end ? caret : inner + text.length,
  };
}

/**
 * What a format command does to `value` with `start`..`end` selected: puts the format on, or
 * takes it off where the whole selection already has it. Null when it cannot be shown there.
 */
export function formatEdit(value: string, start: number, end: number, format: Format): FormatEdit | null {
  const lines = readLines(value);
  const [first, last] = lineRange(lines, start, end);
  const picked = lines.slice(first, last + 1);
  if (format === "codeblock") return codeBlockEdit(lines, first, last, start, end);
  if (format === "quote") return quoteEdit(picked, first, last, start, end);
  if (format === "bullets" || format === "numbers") return listEdit(picked, format === "numbers", start, end);
  // Code over several lines, or in a code block, is a code block.
  if (format === "code" && (lines[first]?.region || (start !== end && segmentsOf(lines, start, end).length > 1)))
    return codeBlockEdit(lines, first, last, start, end);
  if (start === end) return caretEdit(value, format, start);

  const segs = segmentsOf(lines, start, end);
  if (segs.length === 0) return null;
  const off = segs.every((s) => holding(s.spans, format, s.range));
  if (format === "link" && !off) return segs.length === 1 ? linkEdit(segs[0] as Segment) : null;
  const edits: FormatEdit[] = [];
  for (const { line, body, range, spans } of segs) {
    const span = holding(spans, format, range);
    if (span && !off) continue;
    const made = span ? unwrap(body, span, range) : wrap(body, spans, format, range);
    if (!made) return null;
    edits.push(lineEdit(line, made));
  }
  const head = edits[0] as FormatEdit;
  const tail = edits[edits.length - 1] as FormatEdit;
  if (head === tail) return head;
  // One replacement, so one undo takes all of it back.
  let text = "";
  let at = head.from;
  let grown = 0;
  for (const e of edits) {
    if (e === tail) grown = text.length + (e.from - at) - (e.from - head.from);
    text += value.slice(at, e.from) + e.text;
    at = e.to;
  }
  return { from: head.from, to: tail.to, text, start: head.start, end: tail.end + grown };
}

/** Longer selections show no pressed buttons: reading their marks on each key would slow typing. */
const MAX_READ = 5_000;

/** The formats the whole selection already has, for the toolbar's pressed buttons. */
export function activeFormats(value: string, start: number, end: number): ReadonlySet<Format> {
  const on = new Set<Format>();
  if (end - start > MAX_READ) return on;
  const lines = readLines(value);
  const [first, last] = lineRange(lines, start, end);
  const picked = lines.slice(first, last + 1);
  if (picked.every((l) => l.quote > 0)) on.add("quote");
  if (picked[0]?.region && picked.every((l) => l.region === picked[0]?.region)) return on.add("codeblock");
  if (listed(picked).every((l) => isListed(l, false))) on.add("bullets");
  if (listed(picked).every((l) => isListed(l, true))) on.add("numbers");
  const caret = start === end;
  const segs = caret
    ? segmentsOf(readLines(value.slice(0, start) + NEXT + value.slice(start)), start, start + 1)
    : segmentsOf(picked, start, end);
  if (segs.length === 0) return on;
  for (const f of ["bold", "italic", "strike", "code", "link"] as const) if (segs.every((s) => holding(s.spans, f, s.range))) on.add(f);
  return on;
}

/**
 * Makes an edit as if typed, so the browser's own undo takes it back in one step and the
 * field's change handler runs. Browsers without that command get the same text and one event.
 */
export function applyEdit(el: HTMLTextAreaElement, edit: FormatEdit): void {
  el.focus();
  if (edit.from !== edit.to || edit.text) {
    // Only the selection and what differs is typed: the browser's undo selects what it brings back.
    const old = el.value.slice(edit.from, edit.to);
    const { selectionStart, selectionEnd } = el;
    const bare = selectionStart === selectionEnd;
    const most = Math.min(old.length, edit.text.length);
    const mostHead = bare ? most : Math.min(most, selectionStart - edit.from);
    let head = 0;
    while (head < mostHead && old[head] === edit.text[head]) head++;
    const mostTail = bare ? most - head : Math.min(most - head, edit.to - selectionEnd);
    let tail = 0;
    while (tail < mostTail && old[old.length - 1 - tail] === edit.text[edit.text.length - 1 - tail]) tail++;
    const text = edit.text.slice(head, edit.text.length - tail);
    el.setSelectionRange(edit.from + head, edit.to - tail);
    const typed = document.execCommand?.(text ? "insertText" : "delete", false, text);
    if (!typed) {
      el.setRangeText(text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  el.setSelectionRange(edit.start, edit.end);
}
