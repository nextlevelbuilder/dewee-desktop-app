import { type RefObject, useLayoutEffect } from "react";

/** How long the page may take to show its heading, for example while a workspace opens. */
const HEADING_WAIT_MS = 10_000;

/** Whether the person is not focused on anything: the page took the focused control away. */
const focusIsLost = () => document.activeElement === null || document.activeElement === document.body;

/**
 * Moves the focus to the current page's main heading once it is shown, unless the person focuses
 * something else first. Like the frame a new page focuses, it stops being focusable at the next press.
 */
function focusMainHeading(): void {
  const tryNow = (): boolean => {
    if (!focusIsLost()) return true;
    const heading = document.querySelector<HTMLElement>(".shell-route h1");
    if (!heading) return false;
    heading.tabIndex = -1;
    heading.addEventListener("pointerdown", () => heading.removeAttribute("tabindex"), { once: true });
    heading.focus({ preventScroll: true });
    return true;
  };
  if (tryNow()) return;
  const observer = new MutationObserver(() => {
    if (tryNow()) stop();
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
