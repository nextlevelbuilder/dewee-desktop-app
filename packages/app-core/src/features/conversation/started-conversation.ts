/**
 * The conversation a page just started, carried to it in the navigation state: the new
 * conversation screen sends the first turn without a key and opens the key the server made
 * before the conversation list has caught up with it.
 */
export interface StartedConversation {
  agentId: string;
  sessionKey: string;
}

/** The navigation state that opens a just-started conversation. */
export const startedState = (c: StartedConversation) => ({ startedConversation: c });

/**
 * The started conversation in a navigation state, only when it is the one being opened.
 * The state comes from this app's own navigation; it is still read defensively, since
 * history entries outlive the code that wrote them.
 */
export function startedConversation(state: unknown, openId: string | undefined): StartedConversation | null {
  if (!openId || typeof state !== "object" || state === null || !("startedConversation" in state)) return null;
  const c = (state as { startedConversation: unknown }).startedConversation;
  if (typeof c !== "object" || c === null) return null;
  const { agentId, sessionKey } = c as Record<string, unknown>;
  if (typeof agentId !== "string" || !agentId || typeof sessionKey !== "string" || sessionKey !== openId) return null;
  return { agentId, sessionKey };
}
