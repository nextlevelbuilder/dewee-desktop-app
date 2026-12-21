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
