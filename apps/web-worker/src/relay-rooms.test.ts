import { describe, expect, it } from "vitest";
import { resolveOperation } from "./relay";

const ROOM = "0190a67e-2fa1-11d2-883f-0016d3cca427";
const USER = `usr_${"b".repeat(32)}`;
const TASK = "0190a67e-2fa1-11d2-883f-0016d3cca428";

async function room(op: string, body: unknown) {
  const url = new URL(`https://chat.example/workspaces/ws_a/rooms/${op}`);
  const res = await resolveOperation(
    new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    url.pathname,
    url.searchParams,
  );
  return res instanceof Response ? res.status : res;
}
describe("first-party room relay", () => {
  it("keeps the client retry key and addressed recipients intact", async () => {
    const body = {
      room_id: ROOM,
      body_md: "Hi",
      visibility: "addressed_private",
      recipient_user_ids: [USER],
      client_message_id: "retry-1",
    };
    expect(await room("send", body)).toMatchObject({ method: "POST", upstreamPath: "/workspaces/ws_a/rooms/send", body });
  });
  it.each([
    ["directory", {}],
    ["list", { limit: 25, cursor: "next" }],
    ["create", { name: "Design", topic: "Review", visibility: "private" }],
    ["dm", { user_id: USER }],
    ["get", { room_id: ROOM }],
    ["add_member", { room_id: ROOM, user_id: USER, role: "member" }],
    ["remove_member", { room_id: ROOM, user_id: USER }],
    ["history", { room_id: ROOM, user_id: USER, history: "all" }],
    ["defaults", { room_id: ROOM, new_member_history: "all", returning_member_history: "all", expected_version: 1 }],
    ["add_agent", { room_id: ROOM, agent_key: "reviewer" }],
    ["remove_agent", { room_id: ROOM, agent_key: "reviewer" }],
    ["messages", { room_id: ROOM, limit: 10 }],
    ["sync", { room_id: ROOM, cursor: "snapshot" }],
    ["accept", { room_id: ROOM, task_id: TASK }],
    ["read", { room_id: ROOM, public_seq: 3 }],
  ] as const)("relays the allowlisted %s operation unchanged", async (op, body) => {
    expect(await room(op, body)).toEqual({
      name: `collab.${op}`,
      method: "POST",
      upstreamPath: `/workspaces/ws_a/rooms/${op}`,
      body,
      stream: false,
    });
  });

  it("refuses a read verb on the room operation route", async () => {
    const url = new URL("https://chat.example/workspaces/ws_a/rooms/list");
    const result = await resolveOperation(new Request(url), url.pathname, url.searchParams);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(405);
  });

  it("does not forward credentials or a caller-supplied identity", async () => {
    for (const [op, body] of [
      ["list", { actor_user_id: USER }],
      ["send", { sender_kind: "agent" }],
      ["send", { recipient_user_ids: [USER, 42] }],
      ["read", { public_seq: -1 }],
      ["messages", { limit: 1.5 }],
      ["list", { access_token: "injected-value" }],
      ["list", { workspace_id: "ws_b" }],
      ["list?x=1", {}],
      ["get", { room_id: {} }],
      ["unknown", {}],
    ] as const) {
      expect(await room(op, body)).toBe(400);
    }
  });
});
