/**
 * First render of the web app. The page shows a loading skeleton at once, asks the BFF who
 * is signed in with a short timeout and one quick retry, and only then mounts the app with
 * the final parts, so a signed-in deep link is never bounced to sign-in by a guess. When
 * the BFF does not answer, the page says so and retries on its own (when the browser
 * comes back online, and periodically) or when the user asks.
 */
import type { BffParts, BffProbe } from "./bff-runtime";

export const PROBE_TIMEOUT_MS = 2_500;
export const QUICK_RETRY_MS = 1_000;
export const BACKGROUND_RETRY_MS = 15_000;

export type BootView =
  | { kind: "loading" }
  | { kind: "offline"; retrying: boolean; retry: () => void }
  /** `bff` is null when the BFF is missing or offers no sign-in. */
  | { kind: "ready"; bff: BffParts | null };

export interface BootDeps {
  probe(timeoutMs: number): Promise<BffProbe>;
  show(view: BootView): void;
  /** Subscribes to the browser coming back online. */
  onOnline(listener: () => void): () => void;
  wait(ms: number): Promise<void>;
  setTimer(fn: () => void, ms: number): () => void;
}

/** Runs the boot sequence; the returned function stops any pending retry. */
export function startBoot(deps: BootDeps): () => void {
  let done = false;
  let running = false;
  let stopTimer: () => void = () => {};
  let stopOnline: () => void = () => {};

  const finish = (bff: BffParts | null) => {
    done = true;
    stopTimer();
    stopOnline();
    deps.show({ kind: "ready", bff });
  };

  const probe = () => deps.probe(PROBE_TIMEOUT_MS).catch((): BffProbe => ({ status: "unreachable" }));

  /** True once the boot is over: stopped, or the BFF answered either way. */
  const settle = (result: BffProbe): boolean => {
    if (done) return true;
    if (result.status === "unreachable") return false;
    finish(result.status === "ready" ? result.bff : null);
    return true;
  };

  const offline = (retrying: boolean) => deps.show({ kind: "offline", retrying, retry: () => void attempt() });

  const attempt = async () => {
    if (done || running) return;
    running = true;
    stopTimer();
    offline(true);
    try {
      if (settle(await probe())) return;
      offline(false);
      stopTimer = deps.setTimer(() => void attempt(), BACKGROUND_RETRY_MS);
    } finally {
      running = false;
    }
  };

  void (async () => {
    deps.show({ kind: "loading" });
    if (settle(await probe())) return;
    await deps.wait(QUICK_RETRY_MS);
    if (settle(await probe())) return;
    stopOnline = deps.onOnline(() => void attempt());
    offline(false);
    stopTimer = deps.setTimer(() => void attempt(), BACKGROUND_RETRY_MS);
  })();

  return () => {
    done = true;
    stopTimer();
    stopOnline();
  };
}
