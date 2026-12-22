import type { PlacedCard } from "./chat-reducer";
import { keepUntilSignOut } from "./verified-key";

/**
 * Setup cards shown in each conversation, kept for the app session so that opening another
 * conversation and coming back does not lose them: history lists none.
 *
 * Memory only, like unsettled messages (`unsettled.ts`): a reload ends them. They are kept only
 * under a verified identity key, so they are never shown under another account or workspace, and
 * signing the account out on purpose discards them.
 */
const kept = new Map<string, PlacedCard[]>();

/** Records the cards of one conversation (the full set, replacing the last). */
export function keepCards(owner: string, cards: PlacedCard[] | undefined): void {
  if (cards?.length) kept.set(owner, cards);
  else kept.delete(owner);
}

/** The cards kept for a verified key; undefined for any other key. */
export function keptCards(owner: string): PlacedCard[] | undefined {
  return kept.get(owner);
}

keepUntilSignOut({
  keys: () => kept.keys(),
  discard(keys) {
    for (const key of keys) kept.delete(key);
  },
});
