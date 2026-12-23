/**
 * Keeps an idle page honest about whose session it shows. Every tab of a browser shares one
 * BFF session, so another tab can sign this page's account out (and another account in)
 * while this page sits unused, still showing the account and its unsent work. The page reads
 * the session again when it is shown or focused, and when another tab of this app announces
 * a sign-out (`SIGN_OUT_CHANNEL`). Such a message is only a hint that any page of the origin
 * could post, so its content is not read; the session read decides. All the message does by itself
 * is keep a request refused before it from being sent again.
 *
 * Session reads count against the BFF's per-address session limit, which relay requests share
 * (and which people behind one address share). A page switched to and from often reads again
 * at most once per `RECHECK_INTERVAL_MS` for focus and visibility; an announced sign-out is
 * always read, since it is the signal that matters most. One read is under way at a time, and
 * other reasons join it; an announced sign-out arriving meanwhile is read once more after it,
 * since the read under way may have been sent before the sign-out.
 */
import { SIGN_OUT_CHANNEL } from "@dewee/app-core";
import type { BffSignInAdapter } from "./bff-sign-in-adapter";

type Source = Pick<BffSignInAdapter, "recheckSession" | "signOutAnnounced">;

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
  /** The read under way, which a reason to read joins. */
  let reading: Promise<void> | null = null;
  /** A sign-out was announced while a read was under way, which may have been sent before it. */
  let readAgain = false;
  const read = () => {
    if (reading) return;
    reading = adapter.recheckSession().finally(() => {
      reading = null;
      if (readAgain) {
        readAgain = false;
        read();
      }
    });
  };
  /** An announced sign-out: read now, or once more after the read under way. */
  const readAnnounced = () => {
    // At once, not after the read: the same person may be signed in again by the time it answers.
    adapter.signOutAnnounced();
    if (reading) readAgain = true;
    else read();
  };
  const readIfDue = () => {
    if (now() - lastRead < RECHECK_INTERVAL_MS) return;
    lastRead = now();
    read();
  };
  const onVisibility = () => {
    if (env.doc.visibilityState === "visible") readIfDue();
  };
  const onStorage = (e: Event) => {
    // Engines without BroadcastChannel announce through a storage entry that is removed at
    // once. A "storage" event is always a StorageEvent.
    const { key, newValue } = e as StorageEvent;
    if (key === SIGN_OUT_CHANNEL && newValue) readAnnounced();
  };
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
    channel.onmessage = readAnnounced;
  } else env.win.addEventListener("storage", onStorage);
  env.doc.addEventListener("visibilitychange", onVisibility);
  env.win.addEventListener("focus", readIfDue);

  return () => {
    // Nothing can be announced from here on, and the read queued for an announcement is dropped.
    readAgain = false;
    channel?.close();
    channel = null;
    env.win.removeEventListener("storage", onStorage);
    env.doc.removeEventListener("visibilitychange", onVisibility);
    env.win.removeEventListener("focus", readIfDue);
  };
}
