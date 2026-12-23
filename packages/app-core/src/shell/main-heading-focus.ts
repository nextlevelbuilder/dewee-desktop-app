import { type RefObject, useLayoutEffect } from "react";

/** How long the page may take to show its heading, for example while a workspace opens. */
const HEADING_WAIT_MS = 10_000;

/** Focuses a part of the page; like the frame a new page focuses, only until the next press on it. */
function focusOn(element: HTMLElement): void {
  element.tabIndex = -1;
  element.addEventListener("pointerdown", () => element.removeAttribute("tabindex"), { once: true });
  element.focus({ preventScroll: true });
}

/**
 * Moves the focus the page took away to its main heading. A page that shows none, or none yet, gets
 * it on its frame, and the heading takes over once shown unless the person focused something else.
 */
function focusMainHeading(): void {
  /** Whether nothing is left to do: the heading has the focus, or the person put it elsewhere. */
  const settle = (): boolean => {
    const { activeElement } = document;
    // Looked up each time: the frame itself is replaced while a workspace opens.
    const frame = document.querySelector<HTMLElement>(".shell-route");
    const lost = activeElement === null || activeElement === document.body;
    if (!lost && activeElement !== frame) return true;
    const heading = frame?.querySelector<HTMLElement>("h1");
    if (heading) focusOn(heading);
    else if (frame && lost) focusOn(frame);
    return Boolean(heading);
  };
  if (settle()) return;
  const observer = new MutationObserver(() => {
    if (settle()) stop();
  });
  const limit = setTimeout(() => stop(), HEADING_WAIT_MS);
  const stop = () => {
    observer.disconnect();
    clearTimeout(limit);
  };
  observer.observe(document.body, { childList: true, subtree: true });
}

/** When the element of `ref` goes away with the focus inside it, the main heading takes the focus. */
export function useHeadingFocusAfter(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      // Runs just before the element leaves the page, so it still holds the focus.
      if (element?.contains(document.activeElement)) queueMicrotask(focusMainHeading);
    };
  }, [ref]);
}
