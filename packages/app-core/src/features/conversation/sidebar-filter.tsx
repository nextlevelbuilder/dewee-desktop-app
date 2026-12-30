import { ariaKeyShortcut, formatShortcut } from "@dewee/ui";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRuntime, useT } from "../../runtime";
import { fold } from "../../screens/search/match";
import { isComposingKey } from "../../shared/composing-key";
import { focusedControl } from "../../shared/focused-control";
import { bindingMatches, GLOBAL_SHORTCUTS } from "../../shell/shortcut-registry";
import { useSidebarHidden } from "./list-keys";
import { roomMessages } from "./messages";
import { useConversationScope } from "./scope";

/** Folded text as words only, so "ky thuat" finds "# kỹ-thuật". */
const words = (folded: string) => folded.replace(/[\s\p{P}]+/gu, " ").trim();

/** Whether a name holds what the person typed; case, Vietnamese marks and punctuation between words are forgiven. */
export function filterMatches(name: string, typed: string): boolean {
  const query = fold(typed.trim());
  const text = fold(name);
  if (text.includes(query)) return true;
  const wanted = words(query);
  return wanted !== "" && words(text).includes(wanted);
}

/**
 * The quick filter of the conversation list: it narrows what is loaded, and reads nothing.
 * Its shortcut goes to the field from anywhere in Chat; Esc, from the field or a result,
 * clears it and gives focus back to where the person was. What was typed belongs to one
 * account and workspace, and is dropped with them.
 */
export function useSidebarFilter(available: boolean): {
  /** What was typed, trimmed; empty when nothing is filtered. */
  query: string;
  input: RefObject<HTMLInputElement | null>;
  field: ReactNode;
  onKeyDown(e: KeyboardEvent): void;
} {
  const t = useT(roomMessages);
  const { platform } = useRuntime();
  const scope = useConversationScope();
  const input = useRef<HTMLInputElement>(null);
  /** What had focus before the field did; null when that was nothing, or another part of the list. */
  const from = useRef<HTMLElement | null>(null);
  const [typed, setTyped] = useState({ scope, text: "" });
  if (typed.scope !== scope) setTyped({ scope, text: "" });
  const text = available && typed.scope === scope ? typed.text : "";
  const type = (next: string) => setTyped({ scope, text: next });

  useEffect(() => {
    if (!available) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!bindingMatches(e, GLOBAL_SHORTCUTS.filter, platform) || isComposingKey(e)) return;
      // A dialog above the list has the keyboard.
      if (document.querySelector('[aria-modal="true"]')) return;
      const field = input.current;
      const before = focusedControl();
      // A list the person put away comes back to be filtered.
      if (useSidebarHidden.getState().hidden) flushSync(() => useSidebarHidden.setState({ hidden: false }));
      field?.focus();
      // A list hidden beside an open panel cannot take focus: the key does nothing there.
      if (!field || document.activeElement !== field) return;
      e.preventDefault();
      if (before !== field) from.current = before;
      field.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [available, platform]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
    const back = from.current?.isConnected ? from.current : null;
    if (!text && (!back || e.target !== input.current)) return;
    // Handled here: a panel beside the list must not close on the same Esc.
    e.preventDefault();
    type("");
    from.current = null;
    (back ?? input.current)?.focus();
  };

  const field = available && (
    <search className="row cv-filter">
      <input
        ref={input}
        className="input"
        type="search"
        enterKeyHint="search"
        autoComplete="off"
        aria-label={t("filter")}
        aria-keyshortcuts={ariaKeyShortcut(GLOBAL_SHORTCUTS.filter.keys)}
        title={`${t("filter")} (${formatShortcut(GLOBAL_SHORTCUTS.filter.keys)})`}
        placeholder={t("filterPlaceholder")}
        value={text}
        onFocus={(e) => {
          // Coming back from a result keeps the place the person first came from.
          if (e.relatedTarget && e.currentTarget.closest("aside")?.contains(e.relatedTarget)) return;
          from.current = e.relatedTarget instanceof HTMLElement && !e.relatedTarget.matches(".shell-route") ? e.relatedTarget : null;
        }}
        onChange={(e) => type(e.target.value)}
      />
      {text && (
        <button
          type="button"
          className="btn-g"
          aria-label={t("filterClear")}
          title={t("filterClear")}
          onClick={() => {
            type("");
            input.current?.focus();
          }}
        >
          <span aria-hidden="true">✕</span>
        </button>
      )}
    </search>
  );
  return { query: text.trim(), input, field, onKeyDown };
}
