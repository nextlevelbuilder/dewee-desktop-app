import { useEffect, useState } from "react";

/** Longest delay `setTimeout` accepts; longer values fire immediately. */
const MAX_DELAY = 2 ** 31 - 1;

/**
 * Whether `at` has passed. Re-renders when the moment arrives, so a view left open
 * past an expiry updates without user input.
 */
export function useIsPast(at: Date | null | undefined): boolean {
  const [, setTick] = useState(0);
  const past = !!at && at.getTime() <= Date.now();
  useEffect(() => {
    if (!at || past) return;
    let id: ReturnType<typeof setTimeout> | undefined;
    // Re-arm until the moment has passed: a far-off expiry needs several clamped waits.
    const arm = () => {
      const left = at.getTime() - Date.now();
      if (left <= 0) setTick((n) => n + 1);
      else id = setTimeout(arm, Math.min(left + 50, MAX_DELAY));
    };
    arm();
    return () => clearTimeout(id);
  }, [at, past]);
  return past;
}
