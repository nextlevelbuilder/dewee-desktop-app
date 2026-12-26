import type { ClientReason } from "@dewee/core";
import { peekDraft, writeDraft } from "../../features/conversation/drafts";
import type { TurnRefusal } from "../../features/conversation/errors";
import { onScopeChange } from "../../features/conversation/scope";
import { keepUntilSignOut } from "../../features/conversation/verified-key";

/** Why the last send did not open a conversation. A refusal keeps its reason, not its words, so it follows the language. */
export type Problem = { kind: "refused"; clientReason?: ClientReason; refused?: TurnRefusal } | { kind: "unknown" };

/**
 * What goes with the first message's draft (`drafts.ts` holds the text): the agent it is
 * written for, the send still out, and why the last one failed. It lives as the draft does:
 * in memory only, under the same keys, hidden from any other identity and dropped on
 * sign-out. So leaving the screen during a send and coming back cannot send the message
 * twice, point it at another agent, or hide that it may have started already.
 */
export interface FirstMessage {
  /** Empty until an agent is chosen or something is written. */
  agentId: string;
  problem: Problem | null;
  /** The send that is out, or null. */
  sending: symbol | null;
}

const NONE: FirstMessage = Object.freeze({ agentId: "", problem: null, sending: null });
const kept = new Map<string, FirstMessage>();
const scoped = new Map<string, FirstMessage>();
const listeners = new Set<() => void>();

function changed() {
  for (const l of listeners) l();
}

keepUntilSignOut({
  keys: () => kept.keys(),
  discard(keys) {
    for (const key of keys) kept.delete(key);
    changed();
  },
});
onScopeChange(() => {
  scoped.clear();
  changed();
});

export function onFirstMessageChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function peekFirstMessage(verified: string | null, scopedKey: string): FirstMessage {
  return scoped.get(scopedKey) ?? (verified ? kept.get(verified) : undefined) ?? NONE;
}

export function patchFirstMessage(verified: string | null, scopedKey: string, patch: Partial<FirstMessage>): void {
  const next = { ...peekFirstMessage(verified, scopedKey), ...patch };
  if (verified) {
    scoped.delete(scopedKey);
    kept.set(verified, next);
  } else scoped.set(scopedKey, next);
  changed();
}

/**
 * Moves what was kept before the identity was verified to its verified key, as `adoptDraft`
 * does with the text. Call it after `adoptDraft`, from an effect. What was left with no text
 * and no send out belongs to no message, so it goes.
 */
export function adoptFirstMessage(verified: string | null, scopedKey: string): void {
  const earlier = scoped.get(scopedKey);
  if (verified && earlier) {
    scoped.delete(scopedKey);
    kept.set(verified, earlier);
  } else {
    const now = peekFirstMessage(verified, scopedKey);
    if (now === NONE || now.sending || peekDraft(verified, scopedKey)) return;
    if (verified) kept.delete(verified);
    else scoped.delete(scopedKey);
  }
  changed();
}

/** Cancelled: nothing of it is kept, and a send still out no longer touches what is written next. */
export function forgetFirstMessage(verified: string | null, scopedKey: string): void {
  if (verified) kept.delete(verified);
  scoped.delete(scopedKey);
  changed();
}

/**
 * The outcome of `send`, applied where its message is kept now: its key may have become
 * verified since, and its screen may be closed. Started, the text is no longer a draft.
 * Returns false if cancelled or signed out meanwhile, so a late reply cannot take
 * the person away from what they are doing now.
 */
export function settleFirstMessage(send: symbol, problem: Problem | null): boolean {
  for (const map of [kept, scoped]) {
    for (const [key, message] of map) {
      if (message.sending !== send) continue;
      if (problem) map.set(key, { ...message, sending: null, problem });
      else {
        map.delete(key);
        writeDraft(map === kept ? key : null, key, "");
      }
      changed();
      return true;
    }
  }
  return false;
}
