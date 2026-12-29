import { roomRequest, type Transport } from "@dewee/core";
import { WireShapeError } from "../conversation/errors";
import { type Details, details, messagesPage, type RoomMessage, syncPage } from "./wire";

export type Feed = Details & { messages: RoomMessage[]; cursor: string; older?: string; latest: number };

/** Never combine pages taken under different access rules. */
export class PolicyChanged extends Error {}

export function mergeMessages(earlier: RoomMessage[], later: RoomMessage[]) {
  if (!later.length) return earlier;
  return [...new Map([...earlier, ...later].map((m) => [m.id, m])).values()];
}

/**
 * One thread: its first message and everything that answers it, however indirectly. An agent's
 * message names what it answers but no thread, so membership follows the reply chain.
 */
export function threadMessages(messages: RoomMessage[], root: string) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const known = new Map<string, boolean>([[root, true]]);
  const belongs = (id: string): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    known.set(id, false);
    const m = byId.get(id);
    const answer = !!m && [m.root, m.reply].some((up) => !!up && belongs(up));
    known.set(id, answer);
    return answer;
  };
  return messages.filter((m) => belongs(m.id));
}

export async function readFeed(transport: Transport, id: string, signal: AbortSignal, prior?: Feed, older = false) {
  const options = { signal, background: !!prior, fresh: true };
  const room = { room_id: id };
  if (!prior) {
    const [metadata, page] = await Promise.all([
      roomRequest(transport, "get", room, options).then((r) => details(r, id)),
      roomRequest(transport, "messages", room, options).then((r) => messagesPage(r, id)),
    ]);
    if (page.epoch !== metadata.room.epoch) throw new PolicyChanged();
    return {
      feed: { ...metadata, messages: page.messages, older: page.next, cursor: page.cursor, latest: page.latest },
      more: false,
      changed: true,
    };
  }
  if (older && prior.older) {
    const page = messagesPage(await roomRequest(transport, "messages", { ...room, cursor: prior.older }, options), id);
    if (page.epoch !== prior.room.epoch) throw new PolicyChanged();
    if (page.next === prior.older) throw new WireShapeError("rooms.messages");
    // The live cursor still belongs to the newest page. A history read must never jump past a newly committed message.
    return { feed: { ...prior, messages: mergeMessages(page.messages, prior.messages), older: page.next }, more: false, changed: false };
  }
  const page = syncPage(await roomRequest(transport, "sync", { ...room, cursor: prior.cursor }, options), id);
  if (page.epoch !== prior.room.epoch) throw new PolicyChanged();
  if (page.more && page.cursor === prior.cursor) throw new WireShapeError("rooms.sync");
  signal.throwIfAborted();
  const metadata = page.changed ? details(await roomRequest(transport, "get", room, options), id) : prior;
  if (metadata.room.epoch !== prior.room.epoch) throw new PolicyChanged();
  const latest = page.messages.reduce((n, m) => Math.max(n, m.seq ?? 0), prior.latest);
  return {
    feed: { ...prior, ...metadata, messages: mergeMessages(prior.messages, page.messages), cursor: page.cursor, latest },
    more: page.more,
    changed: page.changed,
  };
}
