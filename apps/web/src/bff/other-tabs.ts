/**
 * Keeps an idle page honest about whose session it shows. Every tab of a browser shares one
 * BFF session, so another tab can sign this page's account out (and another account in)
 * while this page sits unused, still showing the account and its unsent work. The page reads
 * the session again when it is shown or focused, and when another tab of this app announces
 * a sign-out (`SIGN_OUT_CHANNEL`). Such a message is only a hint that any page of the origin
 * could post, so its content is not read; the session read decides.
 */
import { SIGN_OUT_CHANNEL } from "@dewee/app-core";
import type { BffSignInAdapter } from "./bff-sign-in-adapter";

type Source = Pick<BffSignInAdapter, "recheckSession">;

/** Where focus, visibility and storage events arrive: the window and its document. */
export interface TabEnvironment {
  win: EventTarget;
  doc: EventTarget & { readonly visibilityState: DocumentVisibilityState };
}

const browser = (): TabEnvironment => ({ win: window, doc: document });

/** Starts watching; the returned function stops it (the page stops it once its account ended). */
export function watchOtherTabs(adapter: Source, env: TabEnvironment = browser()): () => void {
  const check = () => void adapter.recheckSession();
  const onVisibility = () => {
    if (env.doc.visibilityState === "visible") check();
  };
  const onStorage = (e: Event) => {
    // Engines without BroadcastChannel announce through a storage entry that is removed at
    // once. A "storage" event is always a StorageEvent.
    const { key, newValue } = e as StorageEvent;
    if (key === SIGN_OUT_CHANNEL && newValue) check();
  };
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
    channel.onmessage = check;
  } else env.win.addEventListener("storage", onStorage);
  env.doc.addEventListener("visibilitychange", onVisibility);
  env.win.addEventListener("focus", check);

  return () => {
    channel?.close();
    channel = null;
    env.win.removeEventListener("storage", onStorage);
    env.doc.removeEventListener("visibilitychange", onVisibility);
    env.win.removeEventListener("focus", check);
  };
}
