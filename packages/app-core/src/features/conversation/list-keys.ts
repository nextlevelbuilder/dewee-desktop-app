import { type RefObject, useEffect } from "react";
import { create } from "zustand";
import { useRuntime } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { bindingMatches, GLOBAL_SHORTCUTS } from "../../shell/shortcut-registry";

/** Whether the person put the conversation list away. Kept while the app runs, never stored. */
export const useSidebarHidden = create<{ hidden: boolean }>(() => ({ hidden: false }));

/** The conversation before or after the open one, in the order listed; with `unread`, the nearest unread one. */
function step(list: HTMLElement, by: 1 | -1, unread: boolean) {
  const rows = [...list.querySelectorAll<HTMLAnchorElement>("[data-conversations] a.list-i")];
  const at = rows.findIndex((r) => r.getAttribute("aria-current") === "page");
  const from = at < 0 && by < 0 ? rows.length : at;
  for (let n = 1; n <= rows.length; n++) {
    const row = rows[(((from + by * n) % rows.length) + rows.length) % rows.length];
    if (row && (!unread || row.dataset.unread !== undefined)) {
      if (row.getAttribute("aria-current") !== "page") row.click();
      return;
    }
  }
}

/** The keys that hide the conversation list and move through it, while a list is on screen. */
export function useListKeys(list: RefObject<HTMLElement | null>) {
  const { platform } = useRuntime();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = list.current;
      if (!el || isComposingKey(e) || document.querySelector('[aria-modal="true"]')) return;
      const is = (...bindings: (typeof GLOBAL_SHORTCUTS)[keyof typeof GLOBAL_SHORTCUTS][]) =>
        bindings.some((b) => bindingMatches(e, b, platform));
      const g = GLOBAL_SHORTCUTS;
      if (is(g.sidebar)) useSidebarHidden.setState((s) => ({ hidden: !s.hidden }));
      // Alt+Up also fires with Shift held, so the unread keys are asked first.
      else if (is(g.previousUnread, g.previousUnreadMac)) step(el, -1, true);
      else if (is(g.nextUnread, g.nextUnreadMac)) step(el, 1, true);
      else if (is(g.previous, g.previousMac)) step(el, -1, false);
      else if (is(g.next, g.nextMac)) step(el, 1, false);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [list, platform]);
}
