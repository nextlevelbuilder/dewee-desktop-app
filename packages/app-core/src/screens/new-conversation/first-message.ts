import type { ClientReason } from "@dewee/core";
import { draftNote, holdDraft, peekDraft, writeDraft, writeDraftNote } from "../../features/conversation/drafts";
import type { TurnRefusal } from "../../features/conversation/errors";
import { onScopeChange } from "../../features/conversation/scope";
import { keepUntilSignOut } from "../../features/conversation/verified-key";

/** Why the last send did not open a conversation. A refusal keeps its reason, not its words, so it follows the language. */
export type Problem = { kind: "refused"; clientReason?: ClientReason; refused?: TurnRefusal } | { kind: "unknown" };

/**
 * What goes with the first message's draft (`drafts.ts` holds the text): the agent it is
 * written for, the send still out, and why the last one failed. It lives as the draft does,
 * under the same keys, hidden from any other identity and dropped on sign-out. Only the agent
 * is saved with the draft; while a send is out or its outcome unknown the draft is not saved at
 * all, so a restart can never offer it as never sent. So leaving the screen during a send and coming back cannot send the message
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

/** The part of a verified message the device may save: its agent, and nothing while it may be sent. */
function mark(verified: string, message: FirstMessage): void {
  writeDraftNote(verified, message.agentId);
  holdDraft(verified, message.sending !== null || message.problem?.kind === "unknown");
}

export function peekFirstMessage(verified: string | null, scopedKey: string): FirstMessage {
  // A draft restored after a restart brings its agent back.
  const agentId = verified && !kept.has(verified) ? draftNote(verified) : "";
  if (verified && agentId) kept.set(verified, { ...NONE, agentId });
  return scoped.get(scopedKey) ?? (verified ? kept.get(verified) : undefined) ?? NONE;
}

export function patchFirstMessage(verified: string | null, scopedKey: string, patch: Partial<FirstMessage>): void {
  const next = { ...peekFirstMessage(verified, scopedKey), ...patch };
  if (verified) {
    scoped.delete(scopedKey);
    kept.set(verified, next);
    mark(verified, next);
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
    mark(verified, earlier);
  } else {
    const now = peekFirstMessage(verified, scopedKey);
    if (now === NONE || now.sending || peekDraft(verified, scopedKey)) return;
    if (verified) {
      kept.delete(verified);
      mark(verified, NONE);
    } else scoped.delete(scopedKey);
  }
  changed();
}

/** Cancelled: nothing of it is kept, and a send still out no longer touches what is written next. */
export function forgetFirstMessage(verified: string | null, scopedKey: string): void {
  if (verified) {
    kept.delete(verified);
    mark(verified, NONE);
  }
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
      if (problem) {
        const next = { ...message, sending: null, problem };
        map.set(key, next);
        if (map === kept) mark(key, next);
      } else {
        map.delete(key);
        writeDraft(map === kept ? key : null, key, "");
        if (map === kept) mark(key, NONE);
      }
      changed();
      return true;
    }
  }
  return false;
}
