import { classifyError, RpcError, type WorkspaceListing } from "@dewee/core";
import type { SessionWorkspace } from "../../shell/session";
import type { WorkspaceListSource } from "./sign-in-adapter";

/**
 * Waits before each automatic check while a workspace's setup is not finished: quick at first,
 * then rarer. After the last one the app stops asking on its own (about 27 minutes of an open,
 * visible page), because a setup can also be waiting for a person or have failed.
 */
export const CHECK_DELAYS_MS = [10, 15, 30, 60, 60, 120, 120, 300, 300, 300, 300].map((s) => s * 1000);
/** A host that has not read the list by now is asked to, so a workspace still set up is known. */
export const FIRST_READ_MS = 2_000;
/** Coming back to the page checks at once, but no sooner than this after the last check. */
export const RETURN_GAP_MS = 10_000;
export const CHECK_TIMEOUT_MS = 10_000;
/** How long the opened workspace stays in the live region, long enough to be read out. */
const OPENED_SHOWN_MS = 10_000;

export interface WatchView {
  listing: WorkspaceListing | null;
  /** A check the person asked for is running. */
  checking: boolean;
  /**
   * How the person's last check ended when it opened nothing: still none to open, unreadable, or a
   * server too busy to be asked now.
   */
  result: "same" | "failed" | "busy" | null;
  /** Every automatic check was used up; only the person checks from here. */
  over: boolean;
  /** Workspaces that became ready while another one was in use, until opened or dismissed. */
  ready: readonly SessionWorkspace[];
  /** The workspace the last check opened, for a moment. */
  opened: SessionWorkspace | null;
}

export interface WorkspaceWatcher {
  view(): WatchView;
  subscribe(listener: () => void): () => void;
  /** Begins checking; the returned function stops everything. It may be started again. */
  start(): () => void;
  /**
   * The person's own check: runs at once, unless a busy server asked to be left alone for longer,
   * and begins the automatic ones again.
   */
  check(): Promise<void>;
  /** Stops offering a workspace that became ready. */
  dismiss(id: string): void;
}

export interface WatcherEnvironment {
  win: Pick<Window, "addEventListener" | "removeEventListener">;
  doc: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
}

/** How a read of the list ended. */
type ReadEnd = "read" | "failed" | "busy";

const unfinished = (listing: WorkspaceListing) => listing.waiting.filter((w) => w.status === "not_ready").map((w) => w.id);

/** Whether coming back to the page is worth a check: something may have changed in the console. */
const worthChecking = (listing: WorkspaceListing | null) => listing === null || listing.empty || listing.waiting.length > 0;

/**
 * Follows one signed-in account's workspace list. It asks again by itself only while a workspace's
 * setup is not finished, one read at a time, never while the page is hidden, and at most
 * `CHECK_DELAYS_MS.length` times unless the person asks or the list changes. `current` is the
 * workspace open now.
 */
export function createWorkspaceWatcher(
  source: WorkspaceListSource,
  current: () => SessionWorkspace | null,
  env: WatcherEnvironment = { win: window, doc: document },
): WorkspaceWatcher {
  const listeners = new Set<() => void>();
  let view: WatchView = { listing: source.get(), checking: false, result: null, over: false, ready: [], opened: null };
  let running: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let openedTimer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<ReadEnd> | null = null;
  let attempt = 0;
  let checkedAt = 0;
  /** The least the server asked to wait before another read. */
  let holdUntil = 0;

  const update = (next: Partial<WatchView>) => {
    view = { ...view, ...next };
    for (const listener of [...listeners]) listener();
  };

  /** The workspace open now, unless the list says it cannot be used: then none is. */
  const usable = (): SessionWorkspace | null => {
    const now = current();
    return now && source.get()?.waiting.some((w) => w.id === now.id) ? null : now;
  };

  /** Sets the timer for the next automatic check, or none. */
  const plan = () => {
    clearTimeout(timer);
    if (!running || reading) return;
    const { listing } = view;
    const wanted = listing === null || unfinished(listing).length > 0;
    const delay = listing === null && attempt === 0 ? FIRST_READ_MS : CHECK_DELAYS_MS[attempt];
    const over = wanted && delay === undefined;
    if (over !== view.over) update({ over });
    if (!wanted || delay === undefined || env.doc.visibilityState === "hidden") return;
    timer = setTimeout(
      () => {
        attempt += 1;
        void read();
      },
      Math.max(delay, holdUntil - Date.now()),
    );
  };

  /** Reads the list once, joining a read in flight. Resolves how that ended. */
  const read = (): Promise<ReadEnd> => {
    if (reading) return reading;
    const run = running;
    if (!run) return Promise.resolve("failed");
    clearTimeout(timer);
    checkedAt = Date.now();
    const none = usable() === null;
    const wait = new AbortController();
    const stop = () => wait.abort();
    const limit = setTimeout(stop, CHECK_TIMEOUT_MS);
    run.signal.addEventListener("abort", stop, { once: true });
    const ask = async (): Promise<ReadEnd> => {
      let end: ReadEnd = "read";
      try {
        await source.recheck(wait.signal);
      } catch (error) {
        const after = error instanceof RpcError ? error.retryAfterMs : undefined;
        end = after !== undefined || classifyError(error, { operation: "read" }).kind === "rate-limited" ? "busy" : "failed";
        if (after !== undefined) holdUntil = Date.now() + after;
      }
      clearTimeout(limit);
      run.signal.removeEventListener("abort", stop);
      // Stopped meanwhile: another start may already have a read of its own.
      if (running !== run) return end;
      reading = null;
      const now = usable();
      if (none && now) announceOpened(now);
      plan();
      return end;
    };
    reading = ask();
    return reading;
  };

  const announceOpened = (workspace: SessionWorkspace) => {
    clearTimeout(openedTimer);
    update({ opened: workspace });
    openedTimer = setTimeout(() => update({ opened: null }), OPENED_SHOWN_MS);
  };

  const onList = () => {
    const before = view.listing;
    const listing = source.get();
    if (listing === before) return;
    let ready: readonly SessionWorkspace[] = [];
    if (listing) {
      // Only when another one was open before. Otherwise the host opens the first one for an account
      // without any, or the notice of the workspace that cannot be opened offers it.
      const waited = before?.open.length ? new Set(before.waiting.map((w) => w.id)) : new Set<string>();
      const known = new Set(view.ready.map((w) => w.id));
      ready = listing.open.filter((w) => waited.has(w.id) || known.has(w.id));
    }
    if (!before || !listing || unfinished(before).join("\n") !== unfinished(listing).join("\n")) attempt = 0;
    update({ listing, ready, result: null });
    plan();
  };

  const onReturn = () => {
    if (env.doc.visibilityState === "hidden") return clearTimeout(timer);
    const now = Date.now();
    if (worthChecking(view.listing) && now - checkedAt >= RETURN_GAP_MS && now >= holdUntil) void read();
    else plan();
  };

  return {
    view: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      const run = new AbortController();
      running = run;
      // The host read the list as the page started, or is about to.
      checkedAt = Date.now();
      const stopList = source.subscribe(onList);
      env.doc.addEventListener("visibilitychange", onReturn);
      env.win.addEventListener("focus", onReturn);
      onList();
      plan();
      return () => {
        run.abort();
        if (running === run) running = null;
        reading = null;
        clearTimeout(timer);
        clearTimeout(openedTimer);
        stopList();
        env.doc.removeEventListener("visibilitychange", onReturn);
        env.win.removeEventListener("focus", onReturn);
        // Nobody waits for the person's check any more: the next start can begin one.
        if (view.checking) update({ checking: false });
      };
    },
    async check() {
      const run = running;
      if (!run || view.checking) return;
      update({ checking: true, result: null });
      attempt = 0;
      const end = !reading && Date.now() < holdUntil ? "busy" : await read();
      if (running !== run) return;
      update({ checking: false, result: usable() ? null : end === "read" ? "same" : end });
      plan();
    },
    dismiss(id) {
      if (view.ready.some((w) => w.id === id)) update({ ready: view.ready.filter((w) => w.id !== id) });
    },
  };
}
