/**
 * First render of the web app. The page shows a loading skeleton at once, asks the BFF who
 * is signed in with a short timeout and one quick retry, and only then mounts the app with
 * the final parts, so a signed-in deep link is never bounced to sign-in by a guess. When
 * the BFF does not answer, the page says so and retries on its own (when the browser
 * comes back online, and periodically) or when the user asks. When the BFF answers that it
 * is busy (429), the page says that instead, skips the quick retry and tries again after
 * the wait the answer asked for.
 */
import type { BffParts, BffProbe } from "./bff-runtime";

export const PROBE_TIMEOUT_MS = 2_500;
export const QUICK_RETRY_MS = 1_000;
export const BACKGROUND_RETRY_MS = 15_000;
/** Shortest and longest wait honoured from a busy answer's `Retry-After`. */
export const MIN_BUSY_WAIT_MS = 5_000;
export const MAX_BUSY_WAIT_MS = 300_000;

export type BootView =
  | { kind: "loading" }
  /** `offline`: the BFF did not answer. `busy`: it answered that it is throttled. */
  | { kind: "offline" | "busy"; retrying: boolean; retry: () => void }
  /**
   * `bff` is null when the BFF is missing or offers no sign-in. `appViewOrigin` is where
   * mini-app views are served from in either case, or null while views are off.
   */
  | { kind: "ready"; bff: BffParts | null; appViewOrigin: string | null };

export interface BootDeps {
  probe(timeoutMs: number): Promise<BffProbe>;
  show(view: BootView): void;
  /** Subscribes to the browser coming back online. */
  onOnline(listener: () => void): () => void;
  wait(ms: number): Promise<void>;
  setTimer(fn: () => void, ms: number): () => void;
}

/** When to try again: after the wait a busy BFF asked for (within bounds), else the background interval. */
export function retryDelay(result: BffProbe): number {
  if (result.status !== "busy" || result.retryAfterMs === undefined) return BACKGROUND_RETRY_MS;
  return Math.min(Math.max(result.retryAfterMs, MIN_BUSY_WAIT_MS), MAX_BUSY_WAIT_MS);
}

/** Runs the boot sequence; the returned function stops any pending retry. */
export function startBoot(deps: BootDeps): () => void {
  let done = false;
  let running = false;
  let stopTimer: () => void = () => {};
  let stopOnline: () => void = () => {};
  let failing: "offline" | "busy" = "offline";

  const finish = (bff: BffParts | null, appViewOrigin: string | null) => {
    done = true;
    stopTimer();
    stopOnline();
    deps.show({ kind: "ready", bff, appViewOrigin });
  };

  const probe = () => deps.probe(PROBE_TIMEOUT_MS).catch((): BffProbe => ({ status: "unreachable" }));

  /** True once the boot is over: stopped, or the BFF answered either way. */
  const settle = (result: BffProbe): boolean => {
    if (done) return true;
    if (result.status === "unreachable" || result.status === "busy") return false;
    finish(result.status === "ready" ? result.bff : null, result.appViewOrigin);
    return true;
  };

  const explain = (retrying: boolean) => deps.show({ kind: failing, retrying, retry: () => void attempt() });

  /** Says why the BFF could not be used, and schedules the next attempt. */
  const retryLater = (result: BffProbe) => {
    failing = result.status === "busy" ? "busy" : "offline";
    explain(false);
    stopTimer = deps.setTimer(() => void attempt(), retryDelay(result));
  };

  const attempt = async () => {
    if (done || running) return;
    running = true;
    stopTimer();
    explain(true);
    try {
      const result = await probe();
      if (settle(result)) return;
      retryLater(result);
    } finally {
      running = false;
    }
  };

  void (async () => {
    deps.show({ kind: "loading" });
    let result = await probe();
    if (settle(result)) return;
    // A busy BFF asked to wait; a quick retry would only add to its load.
    if (result.status !== "busy") {
      await deps.wait(QUICK_RETRY_MS);
      result = await probe();
      if (settle(result)) return;
    }
    stopOnline = deps.onOnline(() => void attempt());
    retryLater(result);
  })();

  return () => {
    done = true;
    stopTimer();
    stopOnline();
  };
}
