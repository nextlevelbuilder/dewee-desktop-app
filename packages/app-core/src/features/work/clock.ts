import { useEffect, useState } from "react";
import { type Approval, isActionableNow } from "./parse";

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

/**
 * The requests that can still be decided now (`isActionableNow`). Re-renders when the soonest of
 * them expires, so a view left open drops it at that moment without reading the list again.
 */
export function useActionableApprovals(approvals: readonly Approval[] | undefined): Approval[] {
  const now = Date.now();
  const live = (approvals ?? []).filter((a) => isActionableNow(a, now));
  // The item's own Date, so the timer is not re-armed on every render.
  const soonest = live.reduce<Date | null>((s, a) => (a.expiresAt && (!s || a.expiresAt < s) ? a.expiresAt : s), null);
  useIsPast(soonest);
  return live;
}
