import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** How many older pages a jump reads before giving up. */
const MAX_PAGES = 20;
const HIGHLIGHT_MS = 1800;

/**
 * Takes the reader to one message, reading older pages until it is loaded. It only ever shows
 * what the server returns to this person: a message that never arrives is unavailable.
 */
export function useJump({
  ids,
  older,
  paging,
  failed,
  loadOlder,
  list,
  reveal,
  arrived,
}: {
  ids: readonly string[];
  /** The cursor of the next older page, when there is one. */
  older?: string;
  paging?: boolean;
  /** The last read failed. */
  failed: boolean;
  loadOlder(): void;
  list: RefObject<HTMLOListElement | null>;
  reveal(id: string, spot: () => null): void;
  arrived(): void;
}) {
  const [seeking, setSeeking] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [problem, setProblem] = useState<"missing" | "failed" | null>(null);
  const pages = useRef(new Set<string>());
  const jump = useCallback((id: string) => {
    pages.current = new Set();
    setProblem(null);
    setSeeking(id);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again when the pages or what they hold change
  useEffect(() => {
    if (!seeking) return;
    if (ids.includes(seeking)) {
      setSeeking(null);
      setCurrent(seeking);
    } else if (failed) {
      setSeeking(null);
      setProblem("failed");
    } else if (older && (pages.current.has(older) || pages.current.size < MAX_PAGES)) {
      if (!paging) {
        pages.current.add(older);
        loadOlder();
      }
    } else {
      setSeeking(null);
      setProblem("missing");
    }
  }, [seeking, ids, older, paging, failed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each message arrived at
  useEffect(() => {
    if (!current) return;
    // After this commit: showing the row may have to render at once.
    const frame = setTimeout(() => {
      reveal(current, () => null);
      const row = [...(list.current?.children ?? [])].find((li) => (li as HTMLElement).dataset.row === current) as HTMLElement | undefined;
      row?.focus({ preventScroll: true });
      arrived();
    });
    const fade = setTimeout(() => setCurrent(null), HIGHLIGHT_MS);
    return () => {
      clearTimeout(frame);
      clearTimeout(fade);
    };
  }, [current]);

  return { jump, seeking, current, problem, cancel: () => setSeeking(null), dismiss: () => setProblem(null) };
}
