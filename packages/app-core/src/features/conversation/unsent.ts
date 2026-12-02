import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useLocale, useT } from "../../runtime";
import type { SignedInAccount } from "../start/sign-in-flow";
import { draftCount, onDraftsChange } from "./drafts";
import { convMessages } from "./messages";
import { onUnsettledChange, unsettledCount } from "./unsettled";

/** Unsent text a warning is about: messages whose delivery is not settled, and composer drafts. */
export interface UnsentCounts {
  messages: number;
  drafts: number;
}

/**
 * The one count behind every warning about unsent text, so they cannot drift apart:
 * signing out (Settings), closing the desktop window, and reloading or closing the page.
 *
 * A warning counts only what would really be lost. Messages and drafts live in memory
 * only, so a reload or a closed window loses every one of them, and all of them count.
 * A draft persisted for the same verified identity would survive a reload and must not
 * count here; no draft is persisted today.
 *
 * Without an account: what closing or reloading loses. With one: what signing that account
 * out discards.
 */
export function unsentCounts(account?: SignedInAccount): UnsentCounts {
  return { messages: unsettledCount(account), drafts: draftCount(account) };
}

export function unsentTotal(counts: UnsentCounts): number {
  return counts.messages + counts.drafts;
}

function subscribe(listener: () => void): () => void {
  const stopMessages = onUnsettledChange(listener);
  const stopDrafts = onDraftsChange(listener);
  return () => {
    stopMessages();
    stopDrafts();
  };
}

/** Live `unsentCounts`. */
export function useUnsentCounts(account?: SignedInAccount): UnsentCounts {
  const messagesNow = useCallback(() => unsettledCount(account), [account]);
  const draftsNow = useCallback(() => draftCount(account), [account]);
  const messages = useSyncExternalStore(subscribe, messagesNow, messagesNow);
  const drafts = useSyncExternalStore(subscribe, draftsNow, draftsNow);
  return useMemo(() => ({ messages, drafts }), [messages, drafts]);
}

/** Words for counts, the same in every warning ("2 unsent messages and 1 draft"), and whether they name one thing. */
export interface UnsentWords {
  what: string;
  /** Exactly one message or draft: the sentence around `what` says "it", not "them". */
  one: boolean;
}

export function useDescribeUnsent(): (counts: UnsentCounts) => UnsentWords {
  const t = useT(convMessages);
  const locale = useLocale();
  return useCallback(
    (counts: UnsentCounts) => {
      const plural = new Intl.PluralRules(locale);
      const one = (n: number) => plural.select(n) === "one";
      const messages = counts.messages ? t(one(counts.messages) ? "unsentMessage" : "unsentMessages", { n: counts.messages }) : "";
      const drafts = counts.drafts ? t(one(counts.drafts) ? "unsentDraft" : "unsentDrafts", { n: counts.drafts }) : "";
      return {
        what: messages && drafts ? t("unsentBoth", { messages, drafts }) : messages || drafts,
        one: unsentTotal(counts) === 1,
      };
    },
    [t, locale],
  );
}

// Reloading or closing the page: the browser shows its own prompt (it never shows app text).
function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  // Older engines show the prompt only when returnValue is set.
  e.returnValue = "";
}

let guarding = false;
function guardUnload() {
  // Listen only while something would be lost, so the page stays eligible for the back/forward cache.
  const need = unsentTotal(unsentCounts()) > 0;
  if (need === guarding) return;
  if (need) window.addEventListener("beforeunload", onBeforeUnload);
  else window.removeEventListener("beforeunload", onBeforeUnload);
  guarding = need;
}

if (typeof window !== "undefined") {
  subscribe(guardUnload);
  guardUnload();
}
