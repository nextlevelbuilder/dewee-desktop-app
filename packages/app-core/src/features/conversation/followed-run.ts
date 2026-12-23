import { copyKey } from "./chat-reducer";
import type { ChatMessage } from "./types";
import { keepUntilSignOut } from "./verified-key";

/**
 * The run a conversation was last seen answering, so that its outcome, once the server tells it,
 * can be recognised as this run's and no other's.
 */
export interface FollowedRun {
  runId: string;
  /**
   * The newest agent row history held while the run was in flight (`copyKey`), null when it held
   * none; absent while history was not read. A later agent row may be this run's reply.
   */
  after?: string | null;
}

/**
 * Kept in the tab's `sessionStorage` rather than in memory only, as a reload is when it is needed.
 * It holds run ids and history positions, never what anyone wrote, only under a verified identity
 * key, and signing the account out on purpose discards it.
 */
const STORE = "dewee:followed-runs";
/** The most conversations remembered; the oldest go first. */
const MAX_FOLLOWED = 20;

function read(): [string, FollowedRun][] {
  try {
    const raw: unknown = JSON.parse(globalThis.sessionStorage.getItem(STORE) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry): [string, FollowedRun][] => {
      const [key, run] = entry as [unknown, Partial<FollowedRun> | null | undefined];
      if (typeof key !== "string" || typeof run?.runId !== "string" || !run.runId) return [];
      return [[key, { runId: run.runId, ...(run.after === null || typeof run.after === "string" ? { after: run.after } : {}) }]];
    });
  } catch {
    // No storage here, or not what this app wrote: nothing is remembered.
    return [];
  }
}

function write(entries: [string, FollowedRun][]): void {
  try {
    if (entries.length) globalThis.sessionStorage.setItem(STORE, JSON.stringify(entries.slice(-MAX_FOLLOWED)));
    else globalThis.sessionStorage.removeItem(STORE);
  } catch {
    // Storage is full or refused: a reload then claims nothing about the run.
  }
}

/** The run remembered for a verified key, if any. */
export function followedRun(owner: string): FollowedRun | undefined {
  return read().find(([key]) => key === owner)?.[1];
}

/** Remembers `run` for a verified key, or forgets its run when undefined. */
export function followRun(owner: string, run: FollowedRun | undefined): void {
  const entries = read();
  const others = entries.filter(([key]) => key !== owner);
  if (run) write([...others, [owner, run]]);
  else if (others.length < entries.length) write(others);
}

keepUntilSignOut({
  keys: () => read().map(([key]) => key),
  discard: (keys) => write(read().filter(([key]) => !keys.includes(key))),
});

/** The newest agent row of `history`, as `FollowedRun.after` keeps it. */
export function newestReply(history: ChatMessage[]): string | null {
  const row = history.findLast((m) => m.author.kind === "agent");
  return row ? copyKey(row) : null;
}

/**
 * True when `history` ends with an agent's reply that may be the run's. Words an agent wrote
 * before using a tool are not its reply. When no history was read during the run, an earlier
 * reply cannot be told from this one, so any counts: nothing is claimed against it.
 */
export function replyStored(history: ChatMessage[], { after }: FollowedRun): boolean {
  const last = history.at(-1);
  return last?.author.kind === "agent" && !last.midTurn && copyKey(last) !== after;
}

/**
 * The person's own message the run answered, among `rows` as shown, or null when that is a guess:
 * the server may not store the message of a run that failed, and the one above it was answered.
 */
export function questionOf(rows: ChatMessage[], { after }: FollowedRun): string | null {
  const known = after ? rows.findIndex((m) => copyKey(m) === after) : -1;
  // With no earlier reply to start from, only the last row is surely unanswered.
  const start = after === null ? 0 : known >= 0 ? known + 1 : Math.max(rows.length - 1, 0);
  const asked = rows.slice(start).findLast((m) => m.author.kind !== "agent" && m.delivery !== "queued" && m.delivery !== "failed");
  return asked?.author.kind === "me" && asked.text.trim() ? asked.text : null;
}
