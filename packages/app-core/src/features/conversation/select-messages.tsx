import { Icon } from "@dewee/ui";
import {
  createContext,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useServerOrigin } from "../start/sign-in-adapter";
import { copyKey } from "./chat-reducer";
import { spokenText } from "./markdown-text";
import { useConversationScope } from "./scope";
import { selectMessages } from "./select-strings";
import { transcript } from "./transcript";
import type { ChatMessage } from "./types";

/** The messages picked in one conversation, under one account and workspace. */
interface Selection {
  owner: string;
  /** By `copyKey`: a history id is a place in the log, which another message can take. */
  ids: ReadonlySet<string>;
  /** The message last ticked or cleared, where a range starts. */
  anchor?: string;
  /** How the last copy of these very messages ended. */
  outcome?: { copied: boolean; text: string };
}

interface Select {
  /** Null while not selecting. */
  selection: Selection | null;
  change: Dispatch<SetStateAction<Selection | null>>;
  start(): void;
  /** There are messages to select. */
  available: boolean;
  button: RefObject<HTMLButtonElement | null>;
  /** The person just started selecting, and focus has not gone to the log yet. */
  started: RefObject<boolean>;
}
const SelectContext = createContext<Select | null>(null);

/**
 * Joins the header's Select button and the log it selects in. A selection belongs to one
 * conversation, account and workspace: a change of any of them, signing out included, drops it
 * while rendering, before anything of the next one shows, and coming back does not restore it.
 */
export function SelectProvider({
  conversation,
  available,
  children,
}: {
  /** Tells this conversation from any other. */
  conversation: string;
  available: boolean;
  children: ReactNode;
}) {
  const owner = `${useConversationScope()}|${conversation}`;
  const button = useRef<HTMLButtonElement>(null);
  const started = useRef(false);
  const [held, change] = useState<Selection | null>(null);
  const selection = held?.owner === owner ? held : null;
  if (held && !selection) change(null);
  const value = useMemo(
    () => ({
      selection,
      change,
      start: () => {
        started.current = true;
        change({ owner, ids: new Set() });
      },
      available,
      button,
      started,
    }),
    [selection, owner, available],
  );
  return <SelectContext.Provider value={value}>{children}</SelectContext.Provider>;
}

/** An Escape nothing else has used, with no dialog above. */
const closes = (e: globalThis.KeyboardEvent) =>
  e.key === "Escape" && !e.defaultPrevented && !isComposingKey(e) && !document.querySelector('[aria-modal="true"]');

/** Whether a message is selected, under its own key or that of the local message it took over. */
const holds = (ids: ReadonlySet<string>, m: ChatMessage) => ids.has(copyKey(m)) || (!!m.tookOver && ids.has(m.tookOver));

/** Starts and ends selecting messages. */
export function SelectButton({ compact }: { compact?: boolean }) {
  const t = useT(selectMessages);
  const select = useContext(SelectContext);
  if (!select || (!select.available && !select.selection)) return null;
  const { selection, start, change } = select;
  return (
    <button
      ref={select.button}
      type="button"
      className={compact ? "btn-g" : "btn btn-sm cv-select-open"}
      aria-label={t("open")}
      title={t("open")}
      aria-pressed={!!selection}
      onClick={() => (selection ? change(null) : start())}
      onKeyDown={(e) => {
        if (!selection || !closes(e.nativeEvent)) return;
        e.preventDefault();
        change(null);
      }}
    >
      <Icon name="check" size={compact ? 18 : 14} />
      {!compact && <span className="cv-select-label">{t("select")}</span>}
    </button>
  );
}

/** A message's checkbox was used; `range` when Shift was held. */
export type PickMessage = (id: string, picked: boolean, range: boolean) => void;

/** The checkbox in front of a message while selecting. Its state lives in the selection, never in the row. */
export function PickBox({
  id,
  who,
  text,
  picked,
  onPick,
}: {
  id: string;
  who: string;
  /** The message's own text, whose start tells it from others of the same author and time. */
  text: string;
  picked: boolean;
  onPick: PickMessage;
}) {
  const t = useT(selectMessages);
  const start = useMemo(() => {
    const said = [...spokenText(text).replace(/\s+/g, " ").trim()];
    return said.length > 60 ? `${said.slice(0, 60).join("")}…` : said.join("");
  }, [text]);
  return (
    <label
      className="cv-pick"
      data-pick=""
      // Shift+click would also select the page's text up to here.
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
    >
      <input
        type="checkbox"
        aria-label={[t("pick", { who }), start].filter(Boolean).join(": ")}
        checked={picked}
        onChange={(e) => {
          // A checkbox changes on a click, from the mouse or the space bar, which says whether Shift was held.
          const { nativeEvent } = e;
          onPick(id, e.target.checked, nativeEvent instanceof MouseEvent && nativeEvent.shiftKey);
        }}
      />
    </label>
  );
}

/**
 * Selecting in a log. It works on the messages themselves, so a selected one stays selected, and
 * is copied in its place, while its row is not mounted.
 */
export function useMessageSelection({
  messages,
  nameOf,
  list,
  scroller,
  lastInView,
}: {
  messages: ChatMessage[];
  nameOf(m: ChatMessage): string;
  list: RefObject<HTMLElement | null>;
  scroller: RefObject<HTMLElement | null>;
  /** The last message the reader sees. */
  lastInView(): string | undefined;
}): {
  /** Whether a message is selected; undefined while not selecting. */
  picked(m: ChatMessage): boolean | undefined;
  pick: PickMessage;
  /** For the log: Escape ends selecting. */
  onKeyDown(e: KeyboardEvent): void;
  bar: ReactNode;
} {
  const t = useT(selectMessages);
  const locale = useLocale();
  const server = useServerOrigin();
  const select = useContext(SelectContext);
  const selection = select?.selection ?? null;
  const change = select?.change;
  const button = select?.button;
  const started = select?.started;
  const on = !!selection;

  const latest = useRef({ messages, lastInView });
  useLayoutEffect(() => {
    latest.current = { messages, lastInView };
  });
  const pick = useCallback<PickMessage>(
    (id, picked, range) => {
      const { messages } = latest.current;
      change?.((s) => {
        if (!s) return s;
        const to = messages.findIndex((m) => m.id === id);
        const from = range ? messages.findIndex((m) => copyKey(m) === s.anchor || m.tookOver === s.anchor) : -1;
        const anchor = messages[to];
        if (!anchor) return s;
        const ids = new Set(s.ids);
        for (const m of from < 0 ? messages.slice(to, to + 1) : messages.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          ids.delete(copyKey(m));
          if (m.tookOver) ids.delete(m.tookOver);
          if (picked) ids.add(copyKey(m));
        }
        return { owner: s.owner, ids, anchor: copyKey(anchor) };
      });
    },
    [change],
  );

  // Start where the reader is, not at the top of the log: Tab goes on from there, Shift+Tab back.
  // Only when the person starts: a log that mounts again must not take focus from the message field.
  useEffect(() => {
    if (!on || !started?.current) return;
    started.current = false;
    const boxes = [...(list.current?.querySelectorAll<HTMLElement>("li[data-row] [data-pick] input") ?? [])];
    const key = latest.current.lastInView();
    const box = boxes.find((x) => x.closest<HTMLElement>("li[data-row]")?.dataset.row === key) ?? boxes.at(-1);
    box?.focus({ preventScroll: true });
  }, [on, list, started]);

  const close = useCallback(() => {
    change?.(null);
    (button?.current ?? scroller.current)?.focus({ preventScroll: true });
  }, [change, button, scroller]);
  useEffect(() => {
    if (!on) return;
    // With focus nowhere. In the log and the bar `onKeyDown` has it, before a panel's own listener
    // on the window; in the message field or a panel, Esc is theirs.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.target !== document.body || !closes(e)) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on, close]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (!on || !closes(e.nativeEvent)) return;
    e.preventDefault();
    close();
  };

  // Only what is still in the conversation counts and is copied, in its order.
  const chosen = selection ? messages.filter((m) => holds(selection.ids, m)) : [];
  const n = chosen.length;
  const write = () => transcript(chosen, { locale, nameOf, file: t("file"), card: t("card"), server });
  // An outcome is about the text the chosen messages make now: once one of them is changed or gone,
  // neither "Copied" nor the text to copy by hand is true any more, and it is forgotten.
  const now = selection?.outcome && write();
  const outcome = now && selection?.outcome?.text === now.text ? selection.outcome : undefined;
  const stale = !!now && !outcome;
  useEffect(() => {
    if (stale) change?.((s) => s && { ...s, outcome: undefined });
  }, [stale, change]);

  if (!selection || !change) return { picked: () => undefined, pick, onKeyDown, bar: null };
  const copy = async () => {
    if (!n) return;
    const { text } = write();
    const { owner, ids } = selection;
    // The answer may come after the selection changed or was dropped: it is then about nothing on screen.
    const settle = (outcome: Selection["outcome"]) => change((s) => (s?.owner === owner && s.ids === ids ? { ...s, outcome } : s));
    // Taken down first, so that the same outcome is announced again.
    settle(undefined);
    try {
      // Absent on a page without a secure origin, which ends here as a refusal does.
      await navigator.clipboard.writeText(text);
      settle({ copied: true, text });
    } catch {
      settle({ copied: false, text });
    }
  };
  return {
    picked: (m) => holds(selection.ids, m),
    pick,
    onKeyDown,
    bar: (
      <section className="cv-select col" aria-label={t("bar")} onKeyDown={onKeyDown}>
        <div className="row wrap" style={{ gap: 8 }}>
          <span className="grow small" role="status">
            {/* A selected message that left the log is counted out, down to none, never silently. */}
            {n === 0 && !selection.ids.size ? t("hint") : n === 1 ? t("one") : t("count", { n })}
          </span>
          <button type="button" className="btn-p btn-sm" aria-disabled={!n || undefined} onClick={() => void copy()}>
            {t("copy")}
          </button>
          <button type="button" className="btn btn-sm" title={t("doneHint")} onClick={close}>
            {t("done")}
          </button>
        </div>
        <div className="small" role="status">
          {outcome?.copied && t(n === 1 ? "copiedOne" : "copied", { n })} {outcome?.copied && now?.cleaned && t("cleaned")}
        </div>
        {outcome && !outcome.copied && (
          <>
            <div className="small" role="alert">
              {t("refused")} {now?.cleaned && t("cleaned")}
            </div>
            <textarea
              className="input small"
              readOnly
              rows={4}
              aria-label={t("text")}
              value={outcome.text}
              onFocus={(e) => e.currentTarget.select()}
            />
          </>
        )}
      </section>
    ),
  };
}
