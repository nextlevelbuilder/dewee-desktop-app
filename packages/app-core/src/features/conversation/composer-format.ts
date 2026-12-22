import {
  type Block,
  cellRanges,
  closesFence,
  type Fence,
  fenceStart,
  HEADING,
  headingText,
  INLINE,
  MAX_DEPTH,
  marker,
  parseBlocks,
  QUOTE,
  RULE,
  safeHref,
  TASK,
  tableStart,
} from "./markdown-text";

/**
 * The composer's format commands: each turns a text and its selection into one replacement.
 * They write only what `MarkdownText` shows. The line and inline grammar is the renderer's own,
 * and new inline marks are checked by reading the whole text as the renderer does, before and
 * after: a command that cannot be shown (bold inside a code block, a link over two lines)
 * returns null instead of stray marks, and `refusalOf` says why.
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

/** A table, from its head to its last row. */
interface Table {
  open: number;
  last: number;
  cols: number;
  quoted: boolean;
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
  table: Table | null;
  /** Where the line's shown text is, each part formatted by itself: table cells, or all of it. */
  parts: readonly Range[];
  /** The first line of the paragraph this line belongs to: code may run on from line to line in it. */
  para: number;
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

/** Lengths of a line's quote marks, of all its block marks, and of those with a heading's, as deep as the renderer reads. */
function marksOf(text: string): { quote: number; block: number; body: number } {
  let quote = 0;
  let depth = 0;
  for (; depth < MAX_DEPTH && QUOTE.test(text.slice(quote)); depth++) quote += QUOTE_MARK.exec(text.slice(quote))?.[0].length ?? 1;
  let block = quote;
  for (; depth < MAX_DEPTH; depth++) {
    const rest = text.slice(block);
    const m = RULE.test(rest) ? null : marker(rest);
    if (!m) break;
    block = text.length - m.text.length;
    if (TASK.test(m.text)) block += TASK_MARK.exec(m.text)?.[0].length ?? 0;
  }
  const h = depth < MAX_DEPTH ? HEADING.exec(text.slice(block)) : null;
  return { quote, block, body: h ? text.length - (h[2] ?? "").length : block };
}

function readLines(value: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  let open: { fence: Fence; region: Region; quoted: boolean } | null = null;
  let table: Table | null = null;
  /** The paragraph the line above is in, and how far a line must be indented to go on in it. */
  let para: { first: number; quote: number; listed: boolean; indent: number } | null = null;
  const all = value.split("\n");
  for (const [i, text] of all.entries()) {
    const { quote, block, body } = marksOf(text);
    // A quote ends at the first line without its mark, and so does code inside it.
    if (open?.quoted && quote === 0) open = null;
    const line: Line = { start: at, text, quote, body, region: null, table: null, parts: [], para: i };
    const cellsFrom = (from: number) => cellRanges(text.slice(from)).map(([a, b]) => [from + a, from + b] as const);
    if (table && (!text.slice(quote).trim() || (i > table.open + 1 && !text.includes("|")) || (table.quoted && quote === 0))) table = null;
    if (open) {
      line.region = open.region;
      open.region.last = i;
      if (closesFence(text.slice(open.quoted ? quote : 0), open.fence)) {
        open.region.closed = true;
        open = null;
      }
    } else if (table) {
      line.table = table;
      table.last = i;
      // The row under the head only draws the line; cells past the head's are not shown.
      if (i > table.open + 1) line.parts = cellsFrom(table.quoted ? quote : 0).slice(0, table.cols);
    } else {
      const under = all[i + 1];
      const next = under === undefined ? undefined : under.slice(quote > 0 ? marksOf(under).quote : 0);
      const fence = fenceStart(text.slice(block));
      const rule = RULE.test(text.slice(block));
      const from = fence || rule || body > block ? undefined : [quote, block].find((p) => tableStart(text.slice(p), next));
      if (fence) {
        line.region = { open: i, last: i, closed: false };
        open = { fence, region: line.region, quoted: quote > 0 };
      } else if (from !== undefined) {
        line.parts = cellsFrom(from);
        table = { open: i, last: i, cols: line.parts.length, quoted: quote > 0 };
        line.table = table;
      } else if (body > block) {
        const raw = text.slice(body);
        const lead = body + raw.length - raw.trimStart().length;
        line.parts = [[lead, lead + headingText(raw).length]];
      } else if (!rule) line.parts = [[body, text.length]];
    }
    const rest = text.slice(quote);
    const indent = rest.length - rest.trimStart().length;
    if (line.region || line.table || body > block || line.parts.length === 0 || !rest.trim()) para = null;
    else {
      const m = marker(rest);
      // "born in\n1990. Then" is one paragraph; under a list item only an indented line goes on.
      const goesOn = para && para.quote === quote && (para.listed ? !m && indent >= para.indent : !m || (m.ordered && m.start !== 1));
      if (para && goesOn) line.para = para.first;
      else para = { first: i, quote, listed: m !== null, indent: indent + 2 };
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

/** Inline text as a message shows it, without its marks. */
function plainOf(text: string, depth = 0): string {
  let out = "";
  let rest = text;
  while (rest) {
    const m = depth < 4 ? INLINE.exec(rest) : null;
    if (!m) return out + rest;
    out += rest.slice(0, m.index);
    if (m[1]) out += m[2];
    else if (m[10]) out += m[10];
    else out += plainOf((m[4] !== undefined ? m[3] || m[4] : (m[5] ?? m[6] ?? m[7] ?? m[8] ?? m[9])) as string, depth + 1);
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

/** Blocks with their inline marks read away: the same for two texts that show the same words in the same places. */
const shownOf = (blocks: readonly Block[]): unknown[] =>
  blocks.map((b) => {
    if (b.t === "p" || b.t === "h") return [b.t, plainOf(b.text)];
    if (b.t === "quote") return [b.t, shownOf(b.blocks)];
    if (b.t === "list") return [b.t, b.ordered, b.items.map((it) => [it.task, shownOf(it.blocks)])];
    if (b.t === "table") return [b.t, [b.head, ...b.rows.map((r) => r.slice(0, b.head.length))].map((r) => r.map((c) => plainOf(c)))];
    return b;
  });

/** One change to check: `was` stands at `from`..`to` before it and `now` after it. */
interface Change {
  from: number;
  to: number;
  was: string;
  now: string;
}

/** Whether a message shows the same words with the changes made: no mark standing, no block broken. */
function keepsWords(value: string, changes: readonly Change[]): boolean {
  const written = (side: "was" | "now") => {
    let out = "";
    let at = 0;
    for (const c of changes) {
      out += value.slice(at, c.from) + c[side];
      at = c.to;
    }
    return JSON.stringify(shownOf(parseBlocks(out + value.slice(at))));
  };
  return written("was") === written("now");
}

/** The inline code a message shows, in order. Spaces are evened out: a list item takes some off its lines. */
const codeOf = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.t === "quote") return codeOf(b.blocks);
    if (b.t === "list") return b.items.flatMap((it) => codeOf(it.blocks));
    const texts = b.t === "p" || b.t === "h" ? [b.text] : b.t === "table" ? [b.head, ...b.rows].flat() : [];
    return texts.flatMap((text) =>
      spansOf(text)
        .filter((s) => s.format === "code")
        .map((s) => text.slice(s.innerStart, s.innerEnd).replace(/\s+/g, " ")),
    );
  });

/**
 * Whether two readings, each of one or more texts apart from each other, show the same inline
 * code. A mark on one line ends its paragraph, so backticks could lose or change their partner.
 */
function keepsCode(was: readonly string[], now: readonly string[]): boolean {
  const read = (texts: readonly string[]) => JSON.stringify(texts.flatMap((t) => codeOf(parseBlocks(t))));
  return read(was) === read(now);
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

/** A new format's rewrite, and the length of its opening mark. */
type Made = Rewrite & { open: number };

/** The text with `range` in the format, and where that range is now; null when no writing would show it. */
function wrap(text: string, spans: readonly Span[], format: InlineFormat, range: Range): Made | null {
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
    // Marks that run together could also break a format already there, where the other form of
    // the mark might not. (Code shows its marks as typed.)
    if (format !== "code" && others(shown) !== others(spans)) continue;
    return { text: next, start: a + open.length, end: a + open.length + inner.length, open: open.length };
  }
  return null;
}

interface Segment {
  line: Line;
  /** Where `body` starts in the whole text. */
  at: number;
  /** One part of the line's shown text; `range` and `spans` count from its start. */
  body: string;
  range: Range;
  spans: Span[];
  /** Code that runs on over a line break: it stays as typed. */
  literal: boolean;
}

/** The code spans that cross a line break in the paragraph starting at line `first`. */
function crossingCode(lines: readonly Line[], first: number): Range[] {
  const own: Line[] = [];
  for (let i = first; lines[i]?.para === lines[first]?.para; i++) own.push(lines[i] as Line);
  const text = own.map((l) => l.text.slice(l.quote)).join("\n");
  if (own.length < 2 || !text.includes("`")) return [];
  const starts: number[] = [];
  let n = 0;
  for (const l of own) {
    starts.push(n);
    n += l.text.length - l.quote + 1;
  }
  // Spans come in order, so the search goes on from the last line found.
  let i = 0;
  const whole = (p: number) => {
    while ((starts[i + 1] ?? Number.POSITIVE_INFINITY) <= p) i++;
    const l = own[i] as Line;
    return l.start + l.quote + p - (starts[i] ?? 0);
  };
  return spansOf(text)
    .filter((s) => s.format === "code" && text.slice(s.start, s.end).includes("\n"))
    .map((s) => [whole(s.start), whole(s.end - 1) + 1] as const);
}

/** The selected part of each line's shown text, without outer spaces. */
function segmentsOf(lines: readonly Line[], start: number, end: number): Segment[] {
  const out: Segment[] = [];
  const crossing = new Map<number, Range[]>();
  for (const [i, line] of lines.entries()) {
    const stop = line.start + line.text.length;
    if (line.parts.length === 0 || stop <= start || line.start >= end) continue;
    const first = line.para;
    const code = crossing.get(first) ?? (first === i && lines[i + 1]?.para !== i ? [] : crossingCode(lines, first));
    crossing.set(first, code);
    const add = (at: number, to: number, literal: boolean) => {
      if (at >= to || to <= start || at >= end) return;
      const body = line.text.slice(at - line.start, to - line.start);
      const a = Math.max(0, start - at);
      const picked = body.slice(a, Math.max(a, end - at));
      const lead = picked.length - picked.trimStart().length;
      if (picked.trim())
        out.push({ line, at, body, range: [a + lead, a + picked.trimEnd().length], spans: literal ? [] : spansOf(body), literal });
    };
    for (const [a, b] of line.parts) {
      let at = line.start + a;
      const to = line.start + b;
      for (const [x, y] of code) {
        if (y <= at || x >= to) continue;
        add(at, x, false);
        add(Math.max(at, x), Math.min(to, y), true);
        at = Math.min(to, y);
      }
      add(at, to, false);
    }
  }
  return out;
}

/** One part of a line, rewritten. */
function partEdit({ at, body }: Segment, r: Rewrite): FormatEdit {
  return { from: at, to: at + body.length, text: r.text, start: at + r.start, end: at + r.end };
}

/** What `made` changes in a segment. New code shows its text as typed, marks and all, so a plain letter stands in for it. */
function changeOf({ at, body }: Segment, format: InlineFormat, made: Made): Change {
  const [from, to] = [at, at + body.length];
  if (format !== "code") return { from, to, was: body, now: made.text };
  const head = made.text.slice(0, made.start);
  const tail = made.text.slice(made.end);
  return { from, to, was: head.slice(0, -made.open) + NEXT + tail.slice(made.open), now: head + NEXT + tail };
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
function linkEdit(value: string, seg: Segment): FormatEdit | null {
  const { body, range, spans } = seg;
  if (seg.literal) return null;
  const picked = body.slice(...range);
  if (!/\s/.test(picked) && safeHref(picked) && spansOf(`[](${picked})`)[0]?.end === picked.length + 4) {
    const text = `${body.slice(0, range[0])}[](${picked})${body.slice(range[1])}`;
    const made = { text, start: range[0] + 1, end: range[0] + 1, open: 1 };
    return keepsWords(value, [changeOf(seg, "link", made)]) ? partEdit(seg, made) : null;
  }
  const made = wrap(body, spans, "link", range);
  if (!made || !keepsWords(value, [changeOf(seg, "link", made)])) return null;
  const text = made.text.slice(0, made.end) + made.text.slice(made.end).replace("](https://a.b)", "]()");
  return partEdit(seg, { text, start: made.end + 2, end: made.end + 2 });
}

/** A format at a bare caret: leaves or removes the one it is in, formats the word it is in, or opens an empty pair. */
function caretEdit(value: string, format: InlineFormat, caret: number): FormatEdit | null {
  const typed = value.slice(0, caret) + NEXT + value.slice(caret);
  const lines = readLines(value);
  const seg = segmentsOf(readLines(typed), caret, caret + 1)[0];
  if (!seg || seg.literal) return null;
  const { line, body, range, spans } = seg;
  // Beside a table's cells, or in the row that draws its line, any mark would break the table.
  const own = lines.findLast((l) => l.start <= caret);
  if (own?.table && own.parts.length !== line.parts.length) return null;
  const [at] = range;
  /** The same edit without the stand-in letter, whose place is the caret. */
  const untyped = (r: Rewrite): FormatEdit => {
    const e = partEdit(seg, { ...r, text: r.text.slice(0, r.start) + r.text.slice(r.start + 1), end: r.start });
    return { ...e, to: e.to - 1 };
  };
  const inside = holding(spans, format, range);
  if (inside) {
    if (format === "link" && inside.innerEnd - inside.innerStart === 1 && inside.innerStart === at) {
      const address = addressOf(body, inside);
      const text = body.slice(0, inside.start) + address + body.slice(inside.end);
      const e = partEdit(seg, { text, start: inside.start, end: inside.start + address.length });
      return { ...e, to: e.to - 1 };
    }
    if (format === "link" && at >= inside.innerEnd) {
      // In the address: the link goes, and the caret stays after its label.
      const text = body.slice(0, inside.start) + body.slice(inside.innerStart, inside.innerEnd) + body.slice(inside.end);
      const p = inside.start + inside.innerEnd - inside.innerStart;
      const e = partEdit(seg, { text, start: p, end: p });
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
    const word = segmentsOf(lines, a, b)[0];
    if (!word || word.literal) return null;
    if (format === "link") return linkEdit(value, word);
    const made = wrap(word.body, word.spans, format, word.range);
    if (!made || !keepsWords(value, [changeOf(word, format, made)])) return null;
    return { ...partEdit(word, made), start: caret + made.open, end: caret + made.open };
  }
  if (format === "link") {
    const link = { text: `${body.slice(0, at)}[${NEXT}](https://a.b)${body.slice(at + 1)}`, start: at + 1, end: at + 2, open: 1 };
    if (!keepsWords(typed, [changeOf(seg, format, link)])) return null;
    const text = `${body.slice(0, at)}[]()${body.slice(at + 1)}`;
    const e = partEdit(seg, { text, start: at + 1, end: at + 1 });
    return { ...e, to: e.to - 1 };
  }
  const made = wrap(body, spans, format, range);
  if (!made) return null;
  // Taken around a whole span (code, a link's address), the marks have text to hold already.
  if (made.end - made.start > 1 || !keepsWords(typed, [changeOf(seg, format, made)])) return null;
  return untyped(made);
}

/**
 * The first and last line a selection touches; one that only reaches a line's start leaves it out,
 * unless that is the empty end of a code block, which no selection could reach further into.
 */
function lineRange(lines: readonly Line[], start: number, end: number): Range {
  const last = lines.findLastIndex((l) => l.start <= end);
  const first = lines.findLastIndex((l) => l.start <= start);
  const line = lines[last];
  const blockEnd = !line?.text && line?.region?.last === last;
  return [first, last > first && line?.start === end && !blockEnd ? last - 1 : last];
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
  const targets = new Set(listed(picked));
  const off = [...targets].every((l) => isListed(l, ordered));
  if (picked.some((l) => l.region || (l.table && !off))) return null;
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

/** Whether a selection of lines cuts a code block or a table in two. */
const cutsBlock = (picked: readonly Line[], first: number, last: number) =>
  picked.some(({ region, table }) => [region, table].some((b) => b && (b.open < first || b.last > last)));

function quoteEdit(picked: readonly Line[], first: number, last: number, start: number, end: number): FormatEdit | null {
  // On or off, half a code block or table quoted breaks it.
  if (cutsBlock(picked, first, last)) return null;
  if (picked.every((l) => l.quote > 0)) {
    return linesEdit(
      picked,
      picked.map((l) => l.text.replace(QUOTE_MARK, "")),
      start,
      end,
    );
  }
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
    const body = all.slice(1, region.closed ? -1 : undefined);
    const src = all.map((l) => l.text).join("\n");
    const spaces = (text: string) => text.length - text.trimStart().length;
    const at = open.body + spaces(open.text.slice(open.body));
    const fence = fenceStart(open.text.slice(at)) as Fence;
    const typed = open.text.slice(at + fence.len);
    const info = typed.trim();
    // An opening fence that shares its line with a list mark leaves the mark to the first code line.
    const lead = fenceStart(open.text.slice(open.quote)) === null ? open.body : 0;
    let head: Range;
    if (info && (info !== fence.lang || body.every(isBlank))) {
      // More than a language name: words typed on the fence's line, which stay as the first line.
      head = [at, at + fence.len + spaces(typed)];
    } else {
      const under = lead ? body[0] : undefined;
      const indent = under ? under.quote + Math.min(spaces(under.text.slice(under.quote)), open.body - open.quote) : 0;
      head = [lead, Math.min(src.length, open.text.length + 1 + indent)];
    }
    const lastLine = all[all.length - 1] as Line;
    const foot: Range = [region.closed ? Math.max(head[1], lastLine.start - open.start - 1) : src.length, src.length];
    const { text, move } = cut(src, [head, foot]);
    const place = (p: number) => open.start + Math.max(lead, move(Math.max(0, p - open.start)));
    return { from: open.start, to: open.start + src.length, text, start: place(start), end: place(end) };
  }
  if (cutsBlock(picked, first, last)) return null;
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

/** Which lines are in a code block or a table (empty ones aside), and which open one, leaving out those within `from`..`to`. */
const blocksOf = (text: string, from: number, to: number): string =>
  readLines(text)
    .map((l, i) => {
      if (l.start >= from && l.start + l.text.length <= to) return "";
      const block = isBlank(l) ? null : (l.region ?? l.table);
      return block ? `${l.region ? "code" : "table"}${block.open === i ? " opens" : ""},` : "text,";
    })
    .join("");

/**
 * A line format's edit, unless it would change which backticks pair up around it, or make a code
 * block or table of lines that were not in one.
 */
function lineEdit(
  value: string,
  lines: readonly Line[],
  [first, last]: Range,
  start: number,
  end: number,
  format: Format,
): FormatEdit | null {
  const picked = lines.slice(first, last + 1);
  const block = format === "codeblock" || format === "code";
  const e = block
    ? codeBlockEdit(lines, first, last, start, end)
    : format === "quote"
      ? quoteEdit(picked, first, last, start, end)
      : listEdit(picked, format === "numbers", start, end);
  if (!e) return null;
  const [head, tail] = [value.slice(0, e.from), value.slice(e.to)];
  const next = head + e.text + tail;
  // A code block's own lines change with it; the other line formats leave every line what it was.
  const [from, was, now] = block ? [e.from, e.to, e.from + e.text.length] : [0, -1, -1];
  if (blocksOf(value, from, was) !== blocksOf(next, from, now)) return null;
  if (!block) return keepsCode([value], [next]) ? e : null;
  // A code block parts the text above it from the text below, and its own text shows as typed.
  const off = lines[first]?.region;
  const text = off ? e.text : value.slice(e.from, e.to);
  return keepsCode([off ? next : value], [head, text, tail]) ? e : null;
}

/**
 * What a format command does to `value` with `start`..`end` selected: puts the format on, or
 * takes it off where the whole selection already has it. Null when it cannot be shown there.
 */
export function formatEdit(value: string, start: number, end: number, format: Format): FormatEdit | null {
  const lines = readLines(value);
  const [first, last] = lineRange(lines, start, end);
  const line = () => lineEdit(value, lines, [first, last], start, end, format);
  if (format === "codeblock" || format === "quote" || format === "bullets" || format === "numbers") return line();
  const segs = start === end ? [] : segmentsOf(lines, start, end);
  // Code over several lines, or in a code block, is a code block; in a table it is code in each cell.
  if (format === "code" && (lines[first]?.region || (segs.some((s) => s.line !== segs[0]?.line) && !segs.every((s) => s.line.table))))
    return line();
  if (start === end) return caretEdit(value, format, start);

  if (segs.length === 0 || segs.some((s) => s.literal)) return null;
  const off = segs.every((s) => holding(s.spans, format, s.range));
  if (format === "link" && !off) return segs.length === 1 ? linkEdit(value, segs[0] as Segment) : null;
  const edits: FormatEdit[] = [];
  const changes: Change[] = [];
  for (const seg of segs) {
    const { body, range, spans } = seg;
    const span = holding(spans, format, range);
    if (span && !off) continue;
    if (span) {
      edits.push(partEdit(seg, unwrap(body, span, range)));
      continue;
    }
    const made = wrap(body, spans, format, range);
    if (!made) return null;
    edits.push(partEdit(seg, made));
    changes.push(changeOf(seg, format, made));
  }
  if (!off && !keepsWords(value, changes)) return null;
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

/** Why a command was refused, so the note can say what to do instead. */
export type Refusal = "noText" | "code" | "cutBlock" | "listBlock" | "linkSpan" | "linkBrackets" | "marks";

/** The reason `formatEdit` returned null for the same arguments. */
export function refusalOf(value: string, start: number, end: number, format: Format): Refusal {
  const lines = readLines(value);
  const [first, last] = lineRange(lines, start, end);
  const picked = lines.slice(first, last + 1);
  if (format === "bullets" || format === "numbers") return picked.some((l) => l.region || l.table) ? "listBlock" : "marks";
  const region = lines[first]?.region;
  // The whole block would come off, but its text would pair up with backticks outside it.
  if ((format === "codeblock" || format === "code") && region && region === lines[last]?.region) return "marks";
  if (format === "quote" || format === "codeblock" || (format === "code" && picked.some((l) => l.region)))
    return cutsBlock(picked, first, last) ? "cutBlock" : "marks";
  if (start !== end && !value.slice(start, end).trim()) return "noText";
  const segs =
    start === end
      ? segmentsOf(readLines(value.slice(0, start) + NEXT + value.slice(start)), start, start + 1)
      : segmentsOf(lines, start, end);
  if (picked.some((l) => l.region) || segs.some((s) => s.literal || holding(s.spans, "code", s.range))) return "code";
  if (segs.length === 0) return "noText";
  if (format === "link" && segs.length > 1) return "linkSpan";
  if (format === "link" && segs.some((s) => /[[\]]/.test(s.body.slice(...s.range)))) return "linkBrackets";
  return "marks";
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
    : segmentsOf(lines, start, end);
  if (segs.length === 0 || segs.some((s) => s.literal)) return on;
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
