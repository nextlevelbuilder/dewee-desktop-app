import { RpcError, relayCodeOf, withoutFileTokens } from "@dewee/core";
import { WireShapeError } from "../conversation/errors";

export function roomErrorCode(error: unknown) {
  return relayCodeOf(error) ?? (error instanceof RpcError ? error.code.toLowerCase() : undefined);
}

type Row = Record<string, unknown>;
function requireField(ok: unknown): asserts ok {
  if (!ok) throw new WireShapeError("rooms");
}
function row(v: unknown): Row {
  requireField(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Row;
}
function rows(v: unknown) {
  requireField(Array.isArray(v));
  return v.map(row);
}
function text(v: unknown) {
  requireField(typeof v === "string" && v.trim());
  return v;
}
function optional(v: unknown) {
  return v == null || v === "" ? undefined : text(v);
}
function count(v: unknown) {
  requireField(typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  return v;
}
function choice<T extends string>(v: unknown, choices: readonly T[]): T {
  requireField(choices.includes(v as T));
  return v as T;
}
function routeId(value: unknown) {
  const id = text(value);
  requireField(/^[a-zA-Z0-9_-]+$/.test(id));
  return id;
}

export const histories = ["none", "last_20", "last_100", "last_500", "all"] as const;
export type History = (typeof histories)[number];
export const roles = ["owner", "admin", "member", "viewer", "suggest"] as const;
export type Role = (typeof roles)[number];
export type Named = { id: string; name: string };

export function directory(v: unknown) {
  const data = row(v);
  const self = text(data.self_user_id);
  const people = new Map(rows(data.users).map((person) => [text(person.user_id), text(person.name)]));
  return { self, people, truncated: data.truncated === true };
}
export type Directory = ReturnType<typeof directory>;

function summary(v: unknown) {
  const r = row(v);
  const kind = choice(r.kind, ["room", "dm"] as const);
  return {
    id: routeId(r.id),
    kind,
    name: kind === "room" ? text(r.name) : "",
    peer: optional(r.dm_peer_user_id),
    active: r.status === "active",
    topic: typeof r.topic === "string" ? r.topic : "",
    visibility: r.visibility === "workspace" ? ("workspace" as const) : ("private" as const),
    role: choice(r.role, roles),
    epoch: count(r.policy_epoch),
    version: count(r.version),
    latest: count(r.last_public_seq),
    read: count(r.last_read_public_seq),
    first: choice(r.new_member_history, histories),
    returning: choice(r.returning_member_history, histories),
  };
}
export type Room = ReturnType<typeof summary>;

export function roomsPage(v: unknown) {
  const data = row(v);
  return { rooms: rows(data.rooms).map(summary), next: optional(data.next_cursor), self: text(data.self_user_id) };
}
export function createdRoom(v: unknown, kind: Room["kind"]) {
  const room = row(row(v).room);
  requireField(room.kind === kind);
  return routeId(room.id);
}
export function confirmed(v: unknown) {
  requireField(row(v).ok === true);
}
export function details(v: unknown, id: string) {
  const data = row(v);
  const room = summary(data.room);
  requireField(room.id === id);
  return {
    room,
    members: rows(data.members).map((m) => ({ id: text(m.user_id), role: choice(m.role, roles) })),
    agents: rows(data.agents).map((a) => ({ id: text(a.agent_key), name: text(a.name) })),
  };
}
export type Details = ReturnType<typeof details>;

function parseMessage(value: unknown, roomId: string) {
  const m = row(value);
  requireField(m.room_id === roomId);
  const kind = choice(m.sender_kind, ["agent", "human", "system"] as const);
  const visibility = choice(m.visibility, ["public", "addressed_private", "system"] as const);
  const at = Date.parse(text(m.created_at));
  requireField(Number.isFinite(at));
  // Only the exact empty string marks removal. A malformed body fails the whole page.
  const removed = m.body_md === "";
  const body = removed ? "" : withoutFileTokens(text(m.body_md));
  return {
    id: routeId(m.id),
    kind,
    at,
    private: visibility === "addressed_private",
    canReply: !removed && visibility === "public",
    user: optional(m.sender_user_id),
    agent: optional(m.sender_agent_key),
    client: optional(m.client_message_id),
    removed,
    body,
    seq: visibility === "addressed_private" ? undefined : count(m.public_seq),
    reply: optional(m.reply_to_message_id),
    root: optional(m.thread_root_id),
    task: !removed && m.task_id ? routeId(m.task_id) : undefined,
    trace: !removed && m.trace_id ? routeId(m.trace_id) : undefined,
    approval: !removed && visibility === "addressed_private" && kind === "agent" ? optional(m.approval_id) : undefined,
    phase: removed ? undefined : optional(m.phase),
  };
}
export type RoomMessage = ReturnType<typeof parseMessage>;

export function messagesPage(v: unknown, id: string) {
  const data = row(v);
  return {
    messages: rows(data.messages)
      .map((m) => parseMessage(m, id))
      .reverse(),
    next: optional(data.next_cursor),
    cursor: text(data.snapshot_cursor),
    epoch: count(data.policy_epoch),
    latest: count(data.last_public_seq),
  };
}
export function syncPage(v: unknown, id: string) {
  const data = row(v);
  const events = rows(data.events);
  requireField(typeof data.has_more === "boolean");
  const messages = events.flatMap((event) => {
    text(event.event_id);
    text(event.type);
    if (event.type === "collab.message.created") requireField(event.message);
    return event.message ? [parseMessage(event.message, id)] : [];
  });
  return {
    messages,
    changed: events.length !== messages.length,
    cursor: text(data.next_cursor),
    epoch: count(data.policy_epoch),
    more: data.has_more,
  };
}

export function sentMessage(v: unknown, id: string, client: string) {
  const message = parseMessage(row(v).message, id);
  requireField(message.client === client && message.kind === "human");
  return message;
}
