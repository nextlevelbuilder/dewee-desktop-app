import type { RequestOptions, Transport } from "./transport";

export const ROOM_FIELDS = {
  directory: [],
  list: ["cursor", "limit"],
  create: ["name", "topic", "visibility"],
  dm: ["user_id"],
  get: ["room_id"],
  add_member: ["room_id", "user_id", "role", "history"],
  remove_member: ["room_id", "user_id"],
  history: ["room_id", "user_id", "history"],
  defaults: ["room_id", "new_member_history", "returning_member_history", "expected_version"],
  add_agent: ["room_id", "agent_key"],
  remove_agent: ["room_id", "agent_key"],
  messages: ["room_id", "cursor", "limit"],
  send: ["room_id", "body_md", "client_message_id", "visibility", "recipient_user_ids", "reply_to_message_id"],
  sync: ["room_id", "cursor", "limit"],
  accept: ["room_id", "task_id"],
  read: ["room_id", "public_seq"],
  update: ["room_id", "expected_version", "name", "topic", "visibility"],
} as const;

export type RoomOperation = keyof typeof ROOM_FIELDS;

export function isRoomOperation(op: string): op is RoomOperation {
  return Object.hasOwn(ROOM_FIELDS, op);
}

export function isRoomBody(op: RoomOperation, body: unknown): body is Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const fields: readonly string[] = ROOM_FIELDS[op];
  return Object.entries(body).every(([key, value]) => {
    if (!fields.includes(key)) return false;
    if (key === "recipient_user_ids") return Array.isArray(value) && value.length <= 100 && value.every((v) => typeof v === "string");
    if (key === "limit" || key === "public_seq" || key === "expected_version") return Number.isSafeInteger(value) && value >= 0;
    return typeof value === "string";
  });
}

export function roomRequest<T>(
  transport: Pick<Transport, "request">,
  op: RoomOperation,
  params: Record<string, unknown> = {},
  options?: RequestOptions,
): Promise<T> {
  return transport.request<T>(`collab.${op}`, params, options);
}
