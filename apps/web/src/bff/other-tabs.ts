/**
 * Keeps an idle page honest about whose session it shows. Every tab of a browser shares one
 * BFF session, so another tab can sign this page's account out (and another account in)
 * while this page sits unused, still showing the account and its unsent work. The page reads
 * the session again when it is shown or focused, and when another tab of this app announces
 * a sign-out (`SIGN_OUT_CHANNEL`). Such a message is only a hint that any page of the origin
 * could post, so its content is not read; the session read decides.
 *
 * Session reads count against the BFF's per-address session limit, which relay requests share
 * (and which people behind one address share). A page switched to and from often reads again
 * at most once per `RECHECK_INTERVAL_MS` for focus and visibility; an announced sign-out is
 * always read, since it is the signal that matters most.
 */
import { SIGN_OUT_CHANNEL } from "@dewee/app-core";
import type { BffSignInAdapter } from "./bff-sign-in-adapter";

type Source = Pick<BffSignInAdapter, "recheckSession">;

/** The shortest time between two re-reads for focus or visibility. */
export const RECHECK_INTERVAL_MS = 5_000;

/** Where focus, visibility and storage events arrive (the window and its document), and the clock. */
export interface TabEnvironment {
  win: EventTarget;
  doc: EventTarget & { readonly visibilityState: DocumentVisibilityState };
  now?: () => number;
}

const browser = (): TabEnvironment => ({ win: window, doc: document });

/** Starts watching; the returned function stops it (the page stops it once its account ended). */
export function watchOtherTabs(adapter: Source, env: TabEnvironment = browser()): () => void {
  const now = env.now ?? Date.now;
  let lastRead = Number.NEGATIVE_INFINITY;
  const read = () => {
    lastRead = now();
    void adapter.recheckSession();
  };
  const readIfDue = () => {
    if (now() - lastRead >= RECHECK_INTERVAL_MS) read();
  };
  const onVisibility = () => {
    if (env.doc.visibilityState === "visible") readIfDue();
  };
  const onStorage = (e: Event) => {
    // Engines without BroadcastChannel announce through a storage entry that is removed at
    // once. A "storage" event is always a StorageEvent.
    const { key, newValue } = e as StorageEvent;
    if (key === SIGN_OUT_CHANNEL && newValue) read();
  };
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
    channel.onmessage = read;
  } else env.win.addEventListener("storage", onStorage);
  env.doc.addEventListener("visibilitychange", onVisibility);
  env.win.addEventListener("focus", readIfDue);

  return () => {
    channel?.close();
    channel = null;
    env.win.removeEventListener("storage", onStorage);
    env.doc.removeEventListener("visibilitychange", onVisibility);
    env.win.removeEventListener("focus", readIfDue);
  };
}
