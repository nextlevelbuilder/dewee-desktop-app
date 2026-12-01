import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Space kept between the popover and the edge of the window. */
const EDGE = 12;

/**
 * One line of text that ends in an ellipsis when it does not fit, and then shows its full
 * text in a popover on hover, on keyboard focus and on tap, so the full text never depends
 * on a pointer that can hover. The text sits in a button so keyboard and touch users reach
 * it; the popover only repeats the button's own name and is hidden from assistive
 * technology, so screen readers announce the text once. Escape, moving focus away or a tap
 * elsewhere hides it. Text that fits shows no popover.
 *
 * Place it in a box that does not clip (no `overflow: hidden` ancestor near it), because the
 * popover hangs below the text.
 */
export function OverflowText({ text, className }: { text: string; className?: string }) {
  // The text the popover was opened for: a new text may fit, so an old popover never lingers.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === text;
  const wrapRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);

  const show = () => {
    const el = textRef.current;
    if (el && el.scrollWidth > el.clientWidth) setOpenFor(text);
  };
  const hide = () => setOpenFor(null);
  // A popover opened by focus or tap stays while the text keeps focus; hover alone ends with the pointer.
  const leave = () => {
    if (document.activeElement !== textRef.current) hide();
  };

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpenFor(null);
    };
    // Escape dismisses a hover-opened popover too, so it listens on the document.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenFor(null);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The popover starts under the text; near the right edge of the window it moves left to stay in view.
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!open || !pop) return;
    const place = () => {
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
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover is tracked on the wrapper so the pointer can move onto the popover; the button carries focus and tap
    <span ref={wrapRef} className={className ? `ovt ${className}` : "ovt"} onMouseEnter={show} onMouseLeave={leave}>
      <button ref={textRef} type="button" className="ovt-text" onFocus={show} onBlur={hide} onClick={show}>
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
