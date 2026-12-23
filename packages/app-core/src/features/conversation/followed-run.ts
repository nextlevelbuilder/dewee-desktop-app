import { copyKey, ownCopies, type RunState } from "./chat-reducer";
import type { ChatMessage } from "./types";
import { keepUntilSignOut } from "./verified-key";

/**
 * The run a conversation was last seen answering, so that its outcome, once the server tells it,
 * can be recognised as this run's and no other's.
 */
export interface FollowedRun {
  runId: string;
  /**
   * The history row right before the run's turn (`copyKey`), null when the turn is the first;
   * absent while history was not read since the run was first seen.
   */
  after?: string | null;
  /** What started it, when this page did: a message, or a setup card's answer. Absent: only the server told of the run. */
  by?: "message" | "card";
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
      const after = run.after === null || typeof run.after === "string" ? { after: run.after } : {};
      return [[key, { runId: run.runId, ...after, ...(run.by === "message" || run.by === "card" ? { by: run.by } : {}) }]];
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

/** A reply that ends a turn: words an agent wrote before using a tool are not one. */
const isReply = (m: ChatMessage) => m.author.kind === "agent" && !m.midTurn;

/**
 * The row right before the turn of a run still in flight, as `FollowedRun.after` keeps it, or null
 * when the turn is the first. The turn begins at the run's own question, once `history` holds it:
 * the one typed here, or for a run this page did not start the newest one. A question that was
 * answered already is an earlier turn's, and then the turn has no row yet. `handedOver`: the run
 * was started here with a setup card's answer, so no message typed here is its question.
 */
export function rowBeforeRun(history: ChatMessage[], run: Pick<RunState, "question" | "resumed">, handedOver = false): string | null {
  const { question, resumed } = run;
  const newest = history.findLastIndex((m) => m.author.kind !== "agent");
  const card = history[newest]?.cardTurn ? newest : -1;
  const copy = question && ownCopies(history, question.words)[question.before];
  const at = handedOver ? card : copy ? Math.max(history.indexOf(copy), card) : !question && resumed ? newest : -1;
  const row = history[at >= 0 && !history.slice(at + 1).some(isReply) ? at - 1 : history.length - 1];
  return row ? copyKey(row) : null;
}

/** The rows of `rows` after the one `after` names, or undefined when it is not known or not there. */
function rowsSince(rows: ChatMessage[], after: FollowedRun["after"]): ChatMessage[] | undefined {
  if (after === null) return rows;
  const at = after === undefined ? -1 : rows.findIndex((m) => copyKey(m) === after);
  return at < 0 ? undefined : rows.slice(at + 1);
}

/**
 * True when `history` ends with an agent's reply that may be the run's. When it is not known where
 * the run's turn begins, an earlier reply cannot be told from this one, so any counts: nothing is
 * claimed against it.
 */
export function replyStored(history: ChatMessage[], { after }: FollowedRun): boolean {
  const last = (rowsSince(history, after) ?? history).at(-1);
  return !!last && isReply(last);
}

/** True when `history` holds a question newer than the run's: how the run ended is no longer the last word. */
export function askedSince(history: ChatMessage[], { after }: FollowedRun): boolean {
  return (rowsSince(history, after) ?? []).filter((m) => m.author.kind !== "agent").length > 1;
}

/**
 * The person's own message the run answered, among `rows` as shown, or null when that is a guess:
 * the server may not store the message of a run that failed, and the one above it was answered.
 * It is null too when a setup card's answer, and no message, started the run.
 */
export function questionOf(rows: ChatMessage[], { after, by }: FollowedRun): string | null {
  if (by === "card") return null;
  // Not knowing where the turn begins, only the last row is surely unanswered.
  const turn = rowsSince(rows, after) ?? rows.slice(-1);
  const asked = turn.findLast((m) => m.author.kind !== "agent" && m.delivery !== "queued" && m.delivery !== "failed");
  return asked?.author.kind === "me" && asked.text.trim() ? asked.text : null;
}
