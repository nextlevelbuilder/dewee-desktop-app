import { describe, expect, it } from "vitest";
import { newConversationLink } from "./new-conversation-link";

describe("where a new conversation starts", () => {
  it("starts a conversation with an agent on a server without team rooms", () => {
    for (const rooms of ["gated", "dark"]) expect(newConversationLink(false, rooms)).toEqual({ to: "/chat/new", room: false });
  });

  it("opens the room form where rooms are offered and in demo builds", () => {
    expect(newConversationLink(false, "live")).toEqual({ to: "/rooms/new", room: true });
    expect(newConversationLink(true, "gated")).toEqual({ to: "/rooms/new", room: true });
  });
});
