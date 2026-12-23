import { useAvailability, useRuntime } from "../../runtime";

/** Where "start something new" in chat leads, and whether it creates a team room. */
export interface NewConversationLink {
  to: "/rooms/new" | "/chat/new";
  room: boolean;
}

/**
 * The one rule for every "new room / new conversation" entry point: demo builds and servers
 * that offer rooms open the room form; any other server starts a conversation with an agent,
 * the Gateway operation every server serves.
 */
export function newConversationLink(demo: boolean, rooms: string): NewConversationLink {
  const room = demo || rooms === "live" || rooms === "demo";
  return { to: room ? "/rooms/new" : "/chat/new", room };
}

export function useNewConversationLink(): NewConversationLink {
  const { demo } = useRuntime();
  return newConversationLink(demo, useAvailability("rooms"));
}

/**
 * The link that opens the new conversation screen with `agentId` picked. The choice travels in the
 * navigation state, which only this app writes.
 */
export const newConversationWith = (agentId: string) => ({ to: "/chat/new" as const, state: { conversationWith: agentId } });

/** The agent a navigation state asks to write to, read defensively since history entries outlive their code. */
export function conversationWith(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("conversationWith" in state)) return null;
  return typeof state.conversationWith === "string" && state.conversationWith ? state.conversationWith : null;
}
