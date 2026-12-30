import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { create } from "zustand";
import { useT } from "../../runtime";
import { runStepsMessages } from "./messages";

export const STEPS_MIN_WIDTH = 340;
export const STEPS_MAX_WIDTH = 480;
/** What the conversation keeps beside the panel before the panel may grow past its minimum. */
export const CONVERSATION_MIN_WIDTH = 360;
const KEY_STEP = 20;

const clamp = (width: number, max: number) => Math.round(Math.min(max, Math.max(STEPS_MIN_WIDTH, width)));

/**
 * The width the person chose, for as long as the app runs: another reply's steps, or the same
 * ones opened again, come back at it. Never stored, and never narrowed by a small window.
 */
export const useStepsWidth = create<{ width: number }>(() => ({ width: STEPS_MIN_WIDTH }));

/** The widest the panel may be in its room: the side list and a usable conversation come first. */
function widestIn(room: HTMLElement | null | undefined): number {
  // No layout to measure (not shown yet): only the panel's own limit applies.
  if (!room?.clientWidth) return STEPS_MAX_WIDTH;
  const side = room.querySelector<HTMLElement>(":scope > .cv-side")?.offsetWidth ?? 0;
  return clamp(room.clientWidth - side - CONVERSATION_MIN_WIDTH, STEPS_MAX_WIDTH);
}

/** The docked panel's width: the chosen one, held to what its room allows right now. */
export function useDockedWidth(panel: RefObject<HTMLElement | null>, docked: boolean): { width: number; max: number } {
  const chosen = useStepsWidth((s) => s.width);
  const [max, setMax] = useState(STEPS_MAX_WIDTH);
  useLayoutEffect(() => {
    const room = panel.current?.parentElement;
    if (!docked || !room) return;
    // Laid over the conversation, the panel takes no room from it.
    const measure = () =>
      setMax(panel.current && getComputedStyle(panel.current).position === "absolute" ? STEPS_MAX_WIDTH : widestIn(room));
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(room);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [panel, docked]);
  return { width: clamp(chosen, max), max };
}

/**
 * The panel's left edge, dragged or moved with the arrow keys, Home and End. The panel sits on
 * the right, so moving the edge left widens it. Absent where the window leaves no room to choose.
 */
export function StepsResizeHandle({ panelId, width, max, label }: { panelId: string; width: number; max: number; label: string }) {
  const t = useT(runStepsMessages);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const movable = max > STEPS_MIN_WIDTH;
  useLayoutEffect(() => {
    // An edge that goes away mid-drag takes its pointer events with it: end the drag here.
    if (!movable) drag.current = null;
  }, [movable]);
  if (!movable) return null;
  const resize = (next: number) => {
    const to = clamp(next, max);
    // Pushing against a small window's limit moves nothing, so the wider choice is kept.
    if (to !== width) useStepsWidth.setState({ width: to });
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current) return;
    drag.current = { pointer: e.pointerId, x: e.clientX, width };
    // Captured, so the drag goes on over the conversation and over embedded frames.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const from = drag.current;
    if (from?.pointer === e.pointerId) resize(from.width + from.x - e.clientX);
  };
  const endDrag = (e: ReactPointerEvent) => {
    if (drag.current?.pointer === e.pointerId) drag.current = null;
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const next = { ArrowLeft: width + KEY_STEP, ArrowRight: width - KEY_STEP, Home: STEPS_MIN_WIDTH, End: max }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    resize(next);
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable, movable separator is a control, which <hr> is not
    <div
      className="cv-steps-resize"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={panelId}
      aria-valuemin={STEPS_MIN_WIDTH}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={t("resizeValue", { width })}
      title={label}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      // Dragging the edge must not select the conversation's text.
      onMouseDown={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
    />
  );
}
