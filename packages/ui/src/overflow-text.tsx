import {
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isComposingKey } from "./composing-key";

/** Space kept between the popover and the edge of the window. */
const EDGE = 12;
/** How long a hover-opened popover stays after the pointer leaves, so the pointer can reach it. */
const LEAVE_MS = 300;

/**
 * Whether `el`'s text is cut off. Measured in fractional pixels: `scrollWidth` and
 * `clientWidth` are whole numbers, so text that overflows by under a pixel reads as fitting
 * although its ellipsis is drawn.
 */
function isTruncated(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth) return true;
  const range = document.createRange();
  range.selectNodeContents(el);
  const textWidth = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect().width : 0;
  return textWidth - el.getBoundingClientRect().width > 0.01;
}

/**
 * One line of text that ends in an ellipsis when it does not fit, and then shows its full
 * text in a popover on hover, on keyboard focus and on tap, so the full text never depends
 * on a pointer that can hover. The text sits in a button, focusable only while it is cut
 * off; the popover only repeats the button's own name and is hidden from assistive
 * technology, so screen readers announce the text once.
 *
 * The popover is not modal and has no layer behind it: a press anywhere outside it closes
 * it and still reaches what was pressed. A press inside it keeps it open, so its text can be
 * selected, by mouse or touch. Escape closes it and is not passed on. With `below`, a selector for an ancestor
 * such as a header, the popover opens under that ancestor so it never covers the controls in
 * it. Place it where no `overflow: hidden` ancestor clips it.
 */
export function OverflowText({ text, className, below }: { text: string; className?: string; below?: string }) {
  // The text the popover was opened for: a new text may fit, so an old popover never lingers.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === text;
  const [truncated, setTruncated] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  // Opened by a tap or click, or pressed inside: it stays until a press outside, Escape or focus leaving.
  const pinned = useRef(false);
  // The last press inside the wrapper was on the popover. A touch tap moves focus off the
  // button only after the tap ends, so this holds until the next press, not for one task.
  const pressInPopover = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelLeave = () => clearTimeout(leaveTimer.current);
  const show = () => {
    const el = textRef.current;
    if (el && isTruncated(el)) setOpenFor(text);
  };
  const hide = () => {
    cancelLeave();
    pinned.current = false;
    pressInPopover.current = false;
    setOpenFor(null);
  };
  // Hover, focus and tap each cancel a pending close from the pointer leaving earlier.
  const enter = () => {
    cancelLeave();
    show();
  };
  // Hover alone ends shortly after the pointer leaves; focus or a tap keeps the popover.
  const leave = () => {
    if (pinned.current || document.activeElement === textRef.current) return;
    cancelLeave();
    leaveTimer.current = setTimeout(hide, LEAVE_MS);
  };
  const tap = () => {
    pinned.current = true;
    enter();
  };
  const blur = (e: ReactFocusEvent) => {
    // A press (mouse or touch) inside the popover moves focus off the button to nothing;
    // keep it so the text can be selected. Focus moving to another element closes it.
    if (pressInPopover.current && e.relatedTarget === null) return;
    hide();
  };
  const press = (e: ReactPointerEvent) => {
    const inPopover = !!popRef.current?.contains(e.target as Node);
    pressInPopover.current = inPopover;
    if (!inPopover) return;
    cancelLeave();
    pinned.current = true;
  };

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => setTruncated(text !== "" && isTruncated(el));
    measure();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    resize?.observe(el);
    return () => resize?.disconnect();
  }, [text]);

  useEffect(() => () => clearTimeout(leaveTimer.current), []);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      clearTimeout(leaveTimer.current);
      pinned.current = false;
      pressInPopover.current = false;
      setOpenFor(null);
    };
    // No preventDefault: the press goes on to whatever it was meant for.
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close();
    };
    // Captured on the document, so one Escape closes only the popover and nothing behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // Under the text, or under `below`; near the right edge of the window it moves left to stay in view.
  useLayoutEffect(() => {
    const pop = popRef.current;
    const wrap = wrapRef.current;
    if (!open || !pop || !wrap) return;
    const place = () => {
      const box = below ? wrap.closest<HTMLElement>(below) : null;
      pop.style.top = box ? `${box.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top}px` : "";
      pop.style.left = "0px";
      const r = pop.getBoundingClientRect();
      const over = r.right - (document.documentElement.clientWidth - EDGE);
      pop.style.left = `${-Math.max(0, Math.min(over, r.left - EDGE))}px`;
    };
    place();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    resize?.observe(pop);
    window.addEventListener("resize", place);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, below]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover and presses are tracked on the wrapper so the pointer can move onto the popover and select its text; the button carries focus and tap
    <span ref={wrapRef} className={className ? `ovt ${className}` : "ovt"} onMouseEnter={enter} onMouseLeave={leave} onPointerDown={press}>
      <button
        ref={textRef}
        type="button"
        className="ovt-text"
        tabIndex={truncated ? undefined : -1}
        onFocus={enter}
        onBlur={blur}
        onClick={tap}
      >
        {text}
      </button>
      {open && (
        <span ref={popRef} className="ovt-pop card lift" aria-hidden="true">
          {text}
        </span>
      )}
    </span>
  );
}
