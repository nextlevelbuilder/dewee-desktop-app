import { Icon } from "@dewee/ui";
import {
  createContext,
  type Dispatch,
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
import { spokenText } from "./markdown-text";
import { useConversationScope } from "./scope";
import { selectMessages } from "./select-strings";
import { transcript } from "./transcript";
import type { ChatMessage } from "./types";

/** The messages picked in one conversation, under one account and workspace. */
interface Selection {
  owner: string;
  ids: ReadonlySet<string>;
  /** The message last ticked or cleared, where a range starts. */
  anchor?: string;
  /** How the last copy of these very messages ended. */
  outcome?: { kind: "copied"; n: number } | { kind: "refused"; text: string };
}

interface Select {
  /** Null while not selecting. */
  selection: Selection | null;
  change: Dispatch<SetStateAction<Selection | null>>;
  start(): void;
  /** There are messages to select. */
  available: boolean;
  button: RefObject<HTMLButtonElement | null>;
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
  const [held, change] = useState<Selection | null>(null);
  const selection = held?.owner === owner ? held : null;
  if (held && !selection) change(null);
  const value = useMemo(
    () => ({ selection, change, start: () => change({ owner, ids: new Set() }), available, button }),
    [selection, owner, available],
  );
  return <SelectContext.Provider value={value}>{children}</SelectContext.Provider>;
}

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
      className={compact ? "btn-g" : "btn btn-sm"}
      aria-label={t("open")}
      title={t("open")}
      aria-pressed={!!selection}
      onClick={() => (selection ? change(null) : start())}
    >
      <Icon name="check" size={compact ? 18 : 14} />
      {!compact && t("select")}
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
}): { ids: ReadonlySet<string> | null; pick: PickMessage; bar: ReactNode } {
  const t = useT(selectMessages);
  const locale = useLocale();
  const select = useContext(SelectContext);
  const selection = select?.selection ?? null;
  const change = select?.change;
  const button = select?.button;
  const bar = useRef<HTMLElement>(null);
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
        const from = range ? messages.findIndex((m) => m.id === s.anchor) : -1;
        const ids = new Set(s.ids);
        for (const m of from < 0 ? messages.slice(to, to + 1) : messages.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (picked) ids.add(m.id);
          else ids.delete(m.id);
        }
        return { owner: s.owner, ids, anchor: id };
      });
    },
    [change],
  );

  // Start where the reader is, not at the top of the log: Tab goes on from there, Shift+Tab back.
  useEffect(() => {
    if (!on) return;
    const boxes = [...(list.current?.querySelectorAll<HTMLElement>("li[data-row] [data-pick] input") ?? [])];
    const key = latest.current.lastInView();
    const box = boxes.find((x) => x.closest<HTMLElement>("li[data-row]")?.dataset.row === key) ?? boxes.at(-1);
    box?.focus({ preventScroll: true });
  }, [on, list]);

  const close = useCallback(() => {
    change?.(null);
    (button?.current ?? scroller.current)?.focus({ preventScroll: true });
  }, [change, button, scroller]);
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      // Esc in the message field or a panel beside the log is theirs.
      const at = e.target as Node;
      if (at !== document.body && ![scroller, bar, button].some((x) => x?.current?.contains(at))) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on, close, button, scroller]);

  if (!selection || !change) return { ids: null, pick, bar: null };
  // Only what is still in the conversation counts and is copied, in its order.
  const picked = messages.filter((m) => selection.ids.has(m.id));
  const n = picked.length;
  const copy = async () => {
    if (!n) return;
    const text = transcript(picked, { locale, nameOf, file: t("file"), card: t("card") });
    const { owner, ids } = selection;
    // The answer may come after the selection changed or was dropped: it is then about nothing on screen.
    const settle = (outcome: Selection["outcome"]) => change((s) => (s?.owner === owner && s.ids === ids ? { ...s, outcome } : s));
    // Taken down first, so that the same outcome is announced again.
    settle(undefined);
    try {
      // Absent on a page without a secure origin, which ends here as a refusal does.
      await navigator.clipboard.writeText(text);
      settle({ kind: "copied", n });
    } catch {
      settle({ kind: "refused", text });
    }
  };
  const { outcome } = selection;
  return {
    ids: selection.ids,
    pick,
    bar: (
      <section ref={bar} className="cv-select col" aria-label={t("bar")}>
        <div className="row wrap" style={{ gap: 8 }}>
          <span className="grow small" role="status">
            {n === 0 ? t("hint") : n === 1 ? t("one") : t("count", { n })}
          </span>
          <button type="button" className="btn-p btn-sm" aria-disabled={!n || undefined} onClick={() => void copy()}>
            {t("copy")}
          </button>
          <button type="button" className="btn btn-sm" title={t("doneHint")} onClick={close}>
            {t("done")}
          </button>
        </div>
        <div className="small" role="status">
          {outcome?.kind === "copied" && t(outcome.n === 1 ? "copiedOne" : "copied", { n: outcome.n })}
        </div>
        {outcome?.kind === "refused" && (
          <>
            <div className="small" role="alert">
              {t("refused")}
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
