import { ariaKeyShortcut, formatShortcut, Icon } from "@dewee/ui";
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { bindingMatches, GLOBAL_SHORTCUTS } from "../../shell/shortcut-registry";
import { findMessages } from "./find-messages";
import { excerpt, findHits, findQuery, nthAt, rangesIn, startOf } from "./find-text";
import { convMessages } from "./messages";
import type { ChatMessage } from "./types";
import type { ReadingPlace } from "./use-message-window";

interface Find {
  open: boolean;
  setOpen(open: boolean): void;
  /** There are messages to look in. */
  available: boolean;
  button: RefObject<HTMLButtonElement | null>;
  input: RefObject<HTMLInputElement | null>;
  /** What had focus when the key opened find; null when the button did. */
  from: RefObject<HTMLElement | null>;
}
const FindContext = createContext<Find | null>(null);

/**
 * Joins the header's Find button and the log it searches. In the desktop app Ctrl/Cmd+F opens
 * find too, or goes back to its field. In a browser that key stays the browser's own
 * (`shell/shortcut-registry.ts`), and the log mounts every row for it.
 */
export function FindProvider({ available, children }: { available: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const from = useRef<HTMLElement>(null);
  const { platform } = useRuntime();
  useEffect(() => {
    if (!available && !open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!bindingMatches(e, GLOBAL_SHORTCUTS.find, platform) || isComposingKey(e)) return;
      // A dialog above the conversation has the keyboard.
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      if (open) {
        input.current?.focus({ preventScroll: true });
        input.current?.select();
        return;
      }
      const focused = document.activeElement;
      from.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [available, open, platform]);
  const find = useMemo(() => ({ open, setOpen, available, button, input, from }), [open, available]);
  return <FindContext.Provider value={find}>{children}</FindContext.Provider>;
}

/** Opens and closes find. */
export function FindButton({ compact }: { compact?: boolean }) {
  const t = useT(findMessages);
  const find = useContext(FindContext);
  const { platform } = useRuntime();
  const { keys, hosts } = GLOBAL_SHORTCUTS.find;
  const hasKey = hosts.some((h) => h === platform);
  if (!find || (!find.available && !find.open)) return null;
  return (
    <button
      ref={find.button}
      type="button"
      className={compact ? "btn-g" : "btn btn-sm"}
      aria-label={t("open")}
      title={hasKey ? `${t("open")} (${formatShortcut(keys)})` : t("open")}
      aria-keyshortcuts={hasKey ? ariaKeyShortcut(keys) : undefined}
      aria-expanded={find.open}
      onClick={() => {
        find.from.current = null;
        find.setOpen(!find.open);
      }}
    >
      <Icon name="search" size={compact ? 18 : 14} />
      {!compact && t("find")}
    </button>
  );
}

/** A match: its message, and which of the message's matches it is. */
interface At {
  id: string;
  nth: number;
}

/** A place in the log, and whether find had taken the reader away from its end to get there. */
interface LogPlace extends ReadingPlace {
  away: boolean;
}

/** Where searches start from, and where one that finds nothing brings the reader back to. */
interface Start {
  place: LogPlace;
  /** The message of the match they went to there, if any, and where in its text that match starts. */
  id?: string;
  spot?: number;
}

/** The log was not scrolled between the two: its first message in view is where it was. */
const samePlace = (a: ReadingPlace, b: ReadingPlace) =>
  a.rows[0]?.key === b.rows[0]?.key && Math.abs((a.rows[0]?.y ?? 0) - (b.rows[0]?.y ?? 0)) <= 1;

const ALL = "cv-find";
const CURRENT = "cv-find-current";
/** Marks matches without touching the rows' elements; an engine without it still tints the found message. */
const marks = () => (typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined" ? CSS.highlights : null);

/** The match on screen, or the last one there when a card shows fewer than its message holds. */
const rangeAt = (row: Element, query: string, nth: number): Range | undefined => {
  const ranges = rangesIn(row, query);
  return ranges[Math.min(nth, ranges.length - 1)];
};

/** Where a match is, after scrolling a wide code block or table sideways to it. */
function spotOf(range: Range | undefined): DOMRect | null {
  if (!range?.getBoundingClientRect) return null;
  const box = range.startContainer.parentElement?.closest("pre, .md-table");
  if (box) {
    const view = box.getBoundingClientRect();
    const spot = range.getBoundingClientRect();
    if (spot.left < view.left || spot.right > view.right) box.scrollLeft += spot.left - view.left - view.width / 3;
  }
  return range.getBoundingClientRect();
}

/**
 * Find in the loaded messages of a log. It searches the messages themselves, so a match in a row
 * that is not mounted counts too, and `reveal` mounts it when the reader goes there. Moving to a
 * match never animates. Typing only looks ahead: each new query is searched from where the reader
 * was, and brings them back there when it finds nothing. Closing leaves them where they are.
 */
export function useFindInLog({
  messages,
  names,
  list,
  scroller,
  mounted,
  reading,
  hasOlder,
  reveal,
  goBack,
}: {
  messages: ChatMessage[];
  names: string[];
  list: RefObject<HTMLElement | null>;
  scroller: RefObject<HTMLElement | null>;
  /** The mounted rows, or null for all. */
  mounted: readonly number[] | null;
  /** Earlier messages are not loaded yet. */
  hasOlder: boolean;
  reading(): LogPlace;
  reveal(id: string, spotIn: (row: HTMLElement) => DOMRect | null): void;
  goBack(place: LogPlace): void;
}): { bar: ReactNode; current?: string } {
  const find = useContext(FindContext);
  const open = !!find?.open;
  const [typed, setTyped] = useState("");
  const [at, setAt] = useState<At | null>(null);
  const query = open ? findQuery(typed) : "";
  const hits = useMemo(() => findHits(messages, query), [messages, query]);
  const last = hits.at(-1);
  const total = last ? last.before + last.count : 0;
  const hit = at ? hits.find((h) => h.id === at.id) : undefined;
  // A message read again may hold fewer matches than it did.
  const nth = at && hit ? Math.min(at.nth, hit.count - 1) : 0;
  const current = hit?.id;

  const goTo = (next: At, wanted: string) => {
    setAt(next);
    reveal(next.id, (row) => spotOf(rangeAt(row, wanted, next.nth)));
  };
  const start = useRef<Start | null>(null);
  /** Where the last query typed left the log. */
  const left = useRef<LogPlace | null>(null);
  /** The place of a match, or of the last message in view. */
  const indexAt = ({ id, place }: Start) => {
    const index = messages.findIndex((m) => m.id === (id ?? place.rows.at(-1)?.key));
    return index < 0 ? messages.length : index;
  };
  /** Starts at the reader's place and looks back, where a conversation's past is. */
  const type = (text: string) => {
    setTyped(text);
    const wanted = findQuery(text);
    if (wanted === query) return;
    const found = findHits(messages, wanted);
    const now = reading();
    // The reader scrolled since: they are reading there now.
    if (!start.current || !left.current || !samePlace(now, left.current)) start.current = { place: now };
    const here = indexAt(start.current);
    const nearest = found.findLast((h) => h.index <= here) ?? found[0];
    if (nearest) {
      const { id, spot } = start.current;
      const m = messages[nearest.index];
      // In the message they stepped to, go on from that match, not from the message's last one.
      const nth = m && nearest.id === id && spot !== undefined ? nthAt(m, wanted, spot) : nearest.index <= here ? nearest.count - 1 : 0;
      goTo({ id: nearest.id, nth }, wanted);
    } else {
      setAt(null);
      goBack(start.current.place);
    }
    left.current = reading();
  };
  const step = (by: 1 | -1) => {
    if (!total) return;
    let n: number;
    if (hit) n = (hit.before + nth + by + total) % total;
    else {
      // The match they were at is gone: go on from where they are.
      const here = indexAt({ id: at?.id, place: reading() });
      const next = by < 0 ? hits.findLast((h) => h.index <= here) : hits.find((h) => h.index >= here);
      n = next ? next.before + (by < 0 ? next.count - 1 : 0) : by < 0 ? total - 1 : 0;
    }
    const to = hits.findLast((h) => h.before <= n);
    if (!to) return;
    const next = { id: to.id, nth: n - to.before };
    goTo(next, query);
    // They chose to go there, so that is their place now.
    left.current = reading();
    const m = messages[to.index];
    start.current = { id: to.id, spot: m && startOf(m, query, next.nth), place: left.current };
  };
  const close = () => {
    find?.setOpen(false);
    // Back to where the key was pressed or the button that opened it, or to the log once a match
    // took the reader there: the arrow keys then read on from it.
    const from = find?.from.current;
    const target = current ? scroller.current : from?.isConnected ? from : find?.button.current;
    target?.focus({ preventScroll: true });
    // What had focus may no longer take it: the screen's frame after a click on the page.
    if (target && document.activeElement !== target) find?.button.current?.focus({ preventScroll: true });
  };

  // A search starts afresh each time.
  useEffect(() => {
    if (open) return;
    setTyped("");
    setAt(null);
    start.current = null;
    left.current = null;
  }, [open]);

  // Marks what is mounted. Text nodes stay the same across renders unless a message or a name
  // in it changed, so a streamed answer does not mark everything again.
  const shown = mounted ? mounted.join() : "all";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` and `names` say that rows were drawn anew
  useLayoutEffect(() => {
    const registry = marks();
    const ol = list.current;
    if (!registry || !ol || !hits.length) return;
    const withHits = new Set(hits.map((h) => h.id));
    const others = new Highlight();
    const here = new Highlight();
    here.priority = 1;
    for (const row of ol.children) {
      const id = (row as HTMLElement).dataset.row;
      if (id === undefined || !withHits.has(id)) continue;
      const ranges = rangesIn(row, query);
      const mine = id === current ? ranges[Math.min(nth, ranges.length - 1)] : undefined;
      for (const range of ranges) (range === mine ? here : others).add(range);
    }
    registry.set(ALL, others);
    registry.set(CURRENT, here);
    return () => {
      registry.delete(ALL);
      registry.delete(CURRENT);
    };
  }, [hits, query, current, nth, shown, names, list]);

  const message = hit && messages[hit.index];
  const text = useMemo(() => (message ? excerpt(message, query, nth) : ""), [message, query, nth]);

  if (!open) return { bar: null };
  return {
    current,
    bar: (
      <FindBar
        input={find?.input}
        typed={typed}
        searching={query !== ""}
        hasOlder={hasOlder}
        n={hit ? hit.before + nth + 1 : 0}
        total={total}
        message={message}
        text={text}
        onType={type}
        onStep={step}
        onClose={close}
      />
    ),
  };
}

function FindBar({
  input,
  typed,
  searching,
  hasOlder,
  n,
  total,
  message,
  text,
  onType,
  onStep,
  onClose,
}: {
  input?: RefObject<HTMLInputElement | null>;
  typed: string;
  searching: boolean;
  hasOlder: boolean;
  /** The match the reader is at, from 1; 0 when at none. */
  n: number;
  total: number;
  message?: ChatMessage;
  /** The words around the match. */
  text: string;
  onType(text: string): void;
  onStep(by: 1 | -1): void;
  onClose(): void;
}) {
  const t = useT(findMessages);
  const tc = useT(convMessages);
  useEffect(() => input?.current?.focus({ preventScroll: true }), [input]);
  const name = !message
    ? ""
    : message.author.name || tc(message.author.kind === "me" ? "you" : message.author.kind === "agent" ? "agentFallback" : "unknownMember");
  const said = !searching ? "" : total === 0 ? t("noneLoaded") : message ? t("at", { n, total, name, text }) : t("total", { total });
  const onKeyDown = (e: KeyboardEvent) => {
    // Keys that confirm an input method's composition (Vietnamese Telex, for example) are its own.
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === "Escape") onClose();
    else if (e.target !== input?.current) return;
    else if (e.key === "Enter") onStep(e.shiftKey ? 1 : -1);
    else if (e.key === "ArrowUp") onStep(-1);
    else if (e.key === "ArrowDown") onStep(1);
    else return;
    // Handled here: a panel beside the conversation must not close on the same Esc.
    e.preventDefault();
  };
  return (
    <search className="cv-find col" style={{ gap: 4 }} onKeyDown={onKeyDown}>
      <div className="row" style={{ gap: 6 }}>
        <input
          ref={input}
          className="input"
          type="text"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          aria-label={t("input")}
          placeholder={t("placeholder")}
          value={typed}
          onChange={(e) => onType(e.target.value)}
        />
        <span className="cv-find-count small muted" aria-hidden="true">
          {searching && (total === 0 ? t("none") : n ? t("count", { n, total }) : t("total", { total }))}
        </span>
        <button
          type="button"
          className="btn-g"
          aria-label={t("earlier")}
          title={t("earlier")}
          aria-disabled={!total || undefined}
          onClick={() => onStep(-1)}
        >
          <Icon name="chevron" size={18} className="cv-find-up" />
        </button>
        <button
          type="button"
          className="btn-g"
          aria-label={t("later")}
          title={t("later")}
          aria-disabled={!total || undefined}
          onClick={() => onStep(1)}
        >
          <Icon name="chevron" size={18} className="cv-find-down" />
        </button>
        <button type="button" className="btn-g" aria-label={t("close")} title={t("close")} onClick={onClose}>
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      <div className="small muted">{t(hasOlder ? "scopeOlder" : "scope")}</div>
      <div className="sr" role="status" aria-atomic="true">
        {said}
      </div>
    </search>
  );
}
