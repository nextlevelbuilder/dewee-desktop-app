import { matchesShortcut } from "@dewee/ui";
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRuntime } from "../../runtime";
import { mountedRows, type RowRange, rowOffsets, rowsBetween, skippedHeight } from "./row-window";

/** Rows of the log, each one `<li data-row={key}>`; dividers never hold the reading place. */
export interface LogRow {
  key: string;
  divider?: boolean;
  /** Stays mounted wherever it is: it holds an alert, which would be read out again each time it came back. */
  keep?: boolean;
}

/** Rows mounted before the log has been laid out: the newest ones. */
const FIRST_ROWS = 40;
/** The most rows added between known ones that mount before the log is measured again. */
const MAX_NEW_ROWS = 50;
/** Rows kept on each side of the focused one, so Tab reaches its real neighbours. */
const FOCUS_NEIGHBOURS = 3;
/** Within this distance of the end, the reader follows new messages. */
const FOLLOW_PX = 80;
const MIN_OVERSCAN_PX = 600;
const CONTROLS = "button,a,input,select,textarea,summary,label,[role=button],[role=checkbox]";
/** The browser's own find in page, which only sees mounted rows. */
const FIND_KEYS = ["Mod+F", "Mod+G", "F3"];

/** The rows last chosen to mount, by key so that messages added above do not shift them. */
interface Shown {
  keys: string[];
  /** It reached the newest row, so newer ones join it. */
  toEnd: boolean;
}

/** Where the log stood: its scroll position, and the place of each message then in view. */
interface Place {
  top: number;
  height: number;
  client: number;
  rows: { key: string; y: number }[];
}

/** A reader's place: the messages in view with their distance from its top, and whether they follow the end. */
export interface ReadingPlace {
  rows: { key: string; y: number }[];
  following: boolean;
}

/** The rows a text selection covers, by key so that it outlives one of them being removed or getting another id. */
interface Selected {
  keys: string[];
  /** It starts above the log, so earlier rows that arrive join it. */
  fromStart: boolean;
  /** It ends in what follows the rows (the running answer) or below the log, so newer ones join it. */
  toEnd: boolean;
}

function shownRange(shown: Shown | null, count: number, indexOf: ReadonlyMap<string, number>): RowRange {
  const newest = { start: Math.max(0, count - FIRST_ROWS), end: count };
  if (!shown) return newest;
  const firstKey = shown.keys.find((k) => indexOf.has(k));
  const lastKey = shown.keys.findLast((k) => indexOf.has(k));
  if (firstKey === undefined || lastKey === undefined) return newest;
  const start = indexOf.get(firstKey) as number;
  const end = shown.toEnd ? count : (indexOf.get(lastKey) as number) + 1;
  return { start, end: Math.min(Math.max(start, end), start + shown.keys.length + MAX_NEW_ROWS) };
}

/**
 * The rows between the ends of a selection, `end` not included: `start` is -1 above the log
 * and `end` is one past the last row's when it lies below them all.
 */
function selectedRows(ol: HTMLElement, at: Range, count: number, indexOf: ReadonlyMap<string, number>): RowRange {
  const childAt = (node: Node, inList: number): HTMLElement | null => {
    if (node === ol) return (ol.childNodes[inList] as HTMLElement | undefined) ?? null;
    let child: Node | null = node;
    while (child && child.parentNode !== ol) child = child.parentNode;
    return child as HTMLElement | null;
  };
  // An empty stretch has no key of its own: the row beside it tells which rows it stands for.
  const start = () => {
    if (!ol.contains(at.startContainer)) return -1;
    const child = childAt(at.startContainer, at.startOffset);
    if (!child) return count;
    if (child.dataset.row !== undefined) return indexOf.get(child.dataset.row) ?? count;
    const before = (child.previousElementSibling as HTMLElement | null)?.dataset.row;
    return before === undefined ? 0 : (indexOf.get(before) ?? count - 1) + 1;
  };
  const end = () => {
    if (!ol.contains(at.endContainer)) return count + 1;
    const child = childAt(at.endContainer, at.endOffset - 1);
    if (!child) return 0;
    if (child.dataset.row !== undefined) return (indexOf.get(child.dataset.row) ?? count) + 1;
    const after = (child.nextElementSibling as HTMLElement | null)?.dataset.row;
    return after === undefined ? count : (indexOf.get(after) ?? count);
  };
  return { start: start(), end: end() };
}

const rowOf = (node: Node | null): HTMLElement | null =>
  (node instanceof Element ? node : (node?.parentElement ?? null))?.closest<HTMLElement>("li[data-row]") ?? null;

/**
 * Keeps the reading place of a message log, and in a long one (`windowed`) mounts only the
 * rows near the viewport, with empty stretches of the right height for the others.
 *
 * The place is a message and its offset, so it holds whatever changes around it: earlier
 * messages, a streamed answer, an image or widget that gets its height late, a resize. A
 * reader at the end follows the end instead. Focus is never moved.
 *
 * Rows that would lose something by going away stay mounted wherever they are: the focused
 * one, all of a text selection, any whose controls the person used (their open or filled
 * state lives in the row), and those marked `keep`.
 */
export function useMessageWindow({
  rows,
  windowed,
  estimate,
}: {
  rows: readonly LogRow[];
  windowed: boolean;
  /** Height of a row never measured yet, for a log `width` pixels wide. */
  estimate(index: number, width: number): number;
}) {
  const { platform } = useRuntime();
  const scroller = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  const place = useRef<Place>({ top: 0, height: 0, client: 0, rows: [] });
  const heights = useRef(new Map<string, number>());
  const width = useRef(0);
  const [gap, setGap] = useState(0);
  const [shown, setShown] = useState<Shown | null>(null);
  const [used, setUsed] = useState<ReadonlySet<string>>(() => new Set());
  const [focused, setFocused] = useState<string>();
  const [selected, setSelected] = useState<Selected | null>(null);
  const [everything, setEverything] = useState(false);

  const indexOf = useMemo(() => new Map(rows.map((r, i) => [r.key, i])), [rows]);
  const kept = useMemo(() => rows.flatMap((r) => (r.keep ? [r.key] : [])), [rows]);
  const range = shownRange(shown, rows.length, indexOf);

  /** Row tops, computed again only when a height, the rows or the gap changed. */
  const cached = useRef<{ rows: readonly LogRow[]; gap: number; offsets: Float64Array } | null>(null);
  const offsetsNow = () => {
    if (cached.current?.rows !== rows || cached.current.gap !== gap) {
      const heightOf = (i: number) => heights.current.get((rows[i] as LogRow).key) ?? estimate(i, width.current);
      cached.current = { rows, gap, offsets: rowOffsets(rows.length, heightOf, gap) };
    }
    return cached.current.offsets;
  };

  /** Rows to mount, or null for all of them. */
  let mounted: number[] | null = null;
  if (windowed && !everything) {
    const ranges = [range];
    const hold = (key: string | undefined, around: number) => {
      const i = key === undefined ? undefined : indexOf.get(key);
      if (i !== undefined) ranges.push({ start: i - around, end: i + around + 1 });
    };
    for (const key of used) hold(key, 0);
    for (const key of kept) hold(key, 0);
    hold(focused, FOCUS_NEIGHBOURS);
    if (selected) {
      const first = selected.keys.find((k) => indexOf.has(k));
      const last = selected.keys.findLast((k) => indexOf.has(k));
      const start = selected.fromStart ? 0 : first === undefined ? undefined : indexOf.get(first);
      const end = selected.toEnd ? rows.length : last === undefined ? undefined : (indexOf.get(last) as number) + 1;
      if (start !== undefined && end !== undefined) ranges.push({ start, end });
    }
    mounted = mountedRows(rows.length, ranges);
  }
  const skipped = (from: number, to: number) => skippedHeight(offsetsNow(), from, to, gap);

  /** Notes where each message in view is now. */
  const notePlace = (el: HTMLElement, ol: HTMLElement) => {
    const top = el.scrollTop;
    const view = el.getBoundingClientRect();
    const children = ol.children;
    // Rows are in order from top to bottom: find the first one in view.
    let lo = 0;
    let hi = children.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((children[mid] as Element).getBoundingClientRect().bottom > view.top) hi = mid;
      else lo = mid + 1;
    }
    const inView: Place["rows"] = [];
    for (let i = lo; i < children.length; i++) {
      const child = children[i] as HTMLElement;
      const y = child.getBoundingClientRect().top;
      if (inView.length > 0 && y >= view.bottom) break;
      if (child.dataset.row !== undefined && child.dataset.divider === undefined)
        inView.push({ key: child.dataset.row, y: y - view.top + top });
    }
    place.current = { top, height: el.scrollHeight, client: el.clientHeight, rows: inView };
  };

  /** Chooses the rows to mount when those in view come near the edge of the mounted ones. */
  const chooseRows = (el: HTMLElement, ol: HTMLElement, sync: boolean) => {
    if (el.clientHeight === 0 || rows.length === 0) return;
    const offsets = offsetsNow();
    // Where the view is by these heights, read off a message in it: the empty stretches on
    // screen may still be as tall as an earlier guess (a resize changes every guess at once).
    const at = place.current.rows[0];
    const i = at && indexOf.get(at.key);
    const top =
      at && i !== undefined
        ? (offsets[i] as number) + place.current.top - at.y
        : el.getBoundingClientRect().top - ol.getBoundingClientRect().top;
    const bottom = top + el.clientHeight;
    const over = Math.max(MIN_OVERSCAN_PX, el.clientHeight);
    const covers = (r: RowRange) => r.start >= range.start && r.end <= range.end;
    const want = rowsBetween(offsets, top - over, bottom + over);
    const tooMany = range.end - range.start > 3 * (want.end - want.start) + FIRST_ROWS;
    if (shown && covers(rowsBetween(offsets, top - over / 2, bottom + over / 2)) && !tooMany) return;
    const next = { keys: rows.slice(want.start, want.end).map((r) => r.key), toEnd: want.end === rows.length };
    // Rows already in view must be there in this frame; the margin around them can wait.
    if (sync && windowed && !covers(rowsBetween(offsets, top, bottom))) flushSync(() => setShown(next));
    else setShown(next);
  };

  /** Puts the log back in its place after anything changed, then notes the new one. */
  const settle = (sync: boolean) => {
    const el = scroller.current;
    const ol = list.current;
    if (!el || !ol) return;
    const nodes = new Map<string, Element>();
    for (const child of ol.children) {
      const key = (child as HTMLElement).dataset.row;
      if (key === undefined) continue;
      nodes.set(key, child);
      if (!indexOf.has(key)) continue;
      const height = child.getBoundingClientRect().height;
      if (heights.current.get(key) === height) continue;
      heights.current.set(key, height);
      cached.current = null;
    }
    width.current = el.clientWidth;
    setGap(Number.parseFloat(getComputedStyle(ol).rowGap) || 0);

    const was = place.current;
    const end = el.scrollHeight - el.clientHeight;
    // A log that got shorter is moved up by the browser; any other move is the reader's, not reported yet.
    const pulledUp = el.scrollTop < was.top && el.scrollTop >= end - 1;
    if (el.scrollTop !== was.top && !pulledUp) following.current = was.height - el.scrollTop - was.client < FOLLOW_PX;
    const stood = pulledUp ? was.top : el.scrollTop;
    const reading = was.rows.find((r) => nodes.has(r.key));
    if (reading) {
      const y = (nodes.get(reading.key) as Element).getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      const target = stood + y - reading.y;
      if (target !== el.scrollTop) el.scrollTop = target;
    }
    if (following.current) {
      // A reader a little above the end is taken to it when it moves, not by a render that changed nothing.
      const before = was.height - stood - was.client;
      const now = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (!reading || before < 2 || Math.abs(now - before) > 1) el.scrollTop = el.scrollHeight;
    }
    notePlace(el, ol);
    chooseRows(el, ol, sync);
  };

  // After every render: what it added, removed or resized must not move what is being read.
  useLayoutEffect(() => settle(false));

  const latest = useRef({ settle, rows, indexOf, offsetsNow });
  useLayoutEffect(() => {
    latest.current = { settle, rows, indexOf, offsetsNow };
  });
  // Heights that change without a render: images, fonts, a widget's own state, the window.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !scroller.current || !list.current) return;
    const observer = new ResizeObserver(() => latest.current.settle(true));
    observer.observe(scroller.current);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const ol = list.current;
    if (!ol) return;
    const keyOf = (target: EventTarget | null) => rowOf(target as Node | null)?.dataset.row;
    const onUse = (e: Event) => {
      const key = keyOf(e.target);
      // A message's selection box keeps its state outside the row (select-messages.tsx).
      if ((e.target as Element).closest?.("[data-pick]")) return;
      if (key !== undefined && (e.target as Element).closest?.(CONTROLS)) setUsed((s) => (s.has(key) ? s : new Set(s).add(key)));
    };
    const onFocusIn = (e: FocusEvent) => setFocused(keyOf(e.target));
    // Focus that goes nowhere (another window or tab) comes back to the same row.
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget) setFocused(undefined);
    };
    const onSelection = () => {
      const selection = document.getSelection();
      const at = selection && !selection.isCollapsed && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      if (!at?.intersectsNode(ol)) return setSelected(null);
      const { rows, indexOf } = latest.current;
      const { start, end } = selectedRows(ol, at, rows.length, indexOf);
      const keys = rows.slice(Math.max(0, start), end).map((r) => r.key);
      const next = { keys, fromStart: start < 0, toEnd: end > rows.length };
      setSelected((s) =>
        s?.fromStart === next.fromStart && s.toEnd === next.toEnd && s.keys.length === keys.length && s.keys.every((k, i) => k === keys[i])
          ? s
          : next,
      );
    };
    ol.addEventListener("click", onUse, true);
    ol.addEventListener("input", onUse, true);
    ol.addEventListener("focusin", onFocusIn);
    ol.addEventListener("focusout", onFocusOut);
    document.addEventListener("selectionchange", onSelection);
    return () => {
      ol.removeEventListener("click", onUse, true);
      ol.removeEventListener("input", onUse, true);
      ol.removeEventListener("focusin", onFocusIn);
      ol.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("selectionchange", onSelection);
    };
  }, []);

  // Find in page only sees mounted rows: once someone searches, this log stays whole.
  useEffect(() => {
    if (!windowed || platform !== "web") return;
    const onKey = (e: KeyboardEvent) => {
      if (FIND_KEYS.some((k) => matchesShortcut(e, k))) startTransition(() => setEverything(true));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [windowed, platform]);

  /** The reader scrolled. Returns whether they are at the end. */
  const scrolled = () => {
    const el = scroller.current;
    const ol = list.current;
    if (!el || !ol) return following.current;
    // The event for a move made by `settle` says nothing new. The log may have grown since, and
    // noting that height as the known one would hide it from the `settle` that is still to come.
    if (el.scrollTop === place.current.top) return following.current;
    if (el.scrollHeight !== place.current.height) settle(true);
    else {
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_PX;
      notePlace(el, ol);
      chooseRows(el, ol, true);
    }
    return following.current;
  };
  const toEnd = useCallback(() => {
    // Forget the old place first, so its position is not read as the reader scrolling away, nor kept.
    if (scroller.current) place.current = { ...place.current, top: scroller.current.scrollTop, rows: [] };
    following.current = true;
    latest.current.settle(true);
  }, []);

  /**
   * Scrolls until `by` says a row needs no more pixels, mounting it first if needed; `y` is where
   * in the view its top belongs until then. That place is then the reading place. `held` keeps
   * the row there while the log settles.
   */
  const travel = useCallback((key: string, y: number, by: (row: HTMLElement, view: DOMRect) => number, held: boolean) => {
    const el = scroller.current;
    const ol = list.current;
    if (!el || !ol) return;
    // The way to a row never laid out goes by guessed heights, so look again after each move.
    for (let tries = 0; tries < 5; tries++) {
      const { indexOf, offsetsNow } = latest.current;
      const index = indexOf.get(key);
      if (index === undefined) return;
      const view = el.getBoundingClientRect();
      const row = [...ol.children].find((li) => (li as HTMLElement).dataset.row === key) as HTMLElement | undefined;
      const px = row ? by(row, view) : ol.getBoundingClientRect().top - view.top + (offsetsNow()[index] as number) - y;
      const to = Math.max(0, Math.min(el.scrollTop + px, el.scrollHeight - el.clientHeight));
      if (row && Math.abs(to - el.scrollTop) < 1) return;
      // Forget the old place first, or `settle` would hold it.
      place.current = { ...place.current, rows: held ? [{ key, y: y + to }] : [] };
      el.scrollTop = to;
      latest.current.settle(true);
    }
  }, []);
  /**
   * Brings a part of a row into view (`spotIn` says where it is; the row itself without one), and
   * leaves the view alone when it is already there. For event handlers only: it may render at once.
   */
  const reveal = useCallback(
    (key: string, spotIn: (row: HTMLElement) => DOMRect | null) => {
      const height = scroller.current?.clientHeight ?? 0;
      const margin = Math.min(40, height / 8);
      const by = (row: HTMLElement, view: DOMRect) => {
        const spot = spotIn(row) ?? row.getBoundingClientRect();
        const top = spot.top - view.top;
        const shown = top >= margin && top + Math.min(spot.height, height / 2) <= height - margin;
        return shown ? 0 : top - height / 3;
      };
      travel(key, height / 3, by, false);
    },
    [travel],
  );
  /** Where the reader is, to come back to with `goBack`. */
  const reading = useCallback((): ReadingPlace => {
    const { top, rows } = place.current;
    return { rows: rows.map((r) => ({ key: r.key, y: r.y - top })), following: following.current };
  }, []);
  /** Takes the reader back to a place, and to the end if they followed it and it moved on. For event handlers only. */
  const goBack = useCallback(
    (to: ReadingPlace) => {
      const at = to.rows.find((r) => latest.current.indexOf.has(r.key));
      if (at) travel(at.key, at.y, (row, view) => row.getBoundingClientRect().top - view.top - at.y, true);
      if (to.following && !following.current) toEnd();
    },
    [travel, toEnd],
  );

  return { scroller, list, following, mounted, skipped, scrolled, toEnd, reveal, reading, goBack };
}
