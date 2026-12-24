import { copyKey, ownCopies, type RunState, sameWords } from "./chat-reducer";
import type { ChatMessage } from "./types";
import { keepUntilSignOut, onSignOut } from "./verified-key";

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
  /**
   * What started it, when this page did: a message, or a setup card's answer. "other" when the
   * question `after` was placed by turned out not to be the run's. Absent: only the server told of the run.
   */
  by?: "message" | "card" | "other";
}

/**
 * Kept in the tab's `sessionStorage` rather than in memory only, as a reload is when it is needed.
 * It holds run ids and history positions, never what anyone wrote, only under a verified identity
 * key, and signing the account out on purpose discards it.
 */
const STORE = "dewee:followed-runs";
/** The most conversations remembered; the oldest go first. */
const MAX_FOLLOWED = 20;

const ORIGINS: readonly unknown[] = ["message", "card", "other"];

function read(): [string, FollowedRun][] {
  try {
    const raw: unknown = JSON.parse(globalThis.sessionStorage.getItem(STORE) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry): [string, FollowedRun][] => {
      const [key, run] = entry as [unknown, Partial<FollowedRun> | null | undefined];
      if (typeof key !== "string" || typeof run?.runId !== "string" || !run.runId) return [];
      const after = run.after === null || typeof run.after === "string" ? { after: run.after } : {};
      return [[key, { runId: run.runId, ...after, ...(ORIGINS.includes(run.by) ? { by: run.by } : {}) }]];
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

/** The run a `chat.send` says it started, if it does. */
export function startedRun(answer: unknown): string | undefined {
  const { runId } = (answer ?? {}) as { runId?: unknown };
  return typeof runId === "string" && runId ? runId : undefined;
}

/**
 * The runs that began a conversation from the new-conversation screen, each with a key of its
 * account when that was verified. In memory and ids only: it says what started a run, and never
 * that one is still to be followed. `seen`: its conversation showed how it ended.
 */
const firstRuns = new Map<string, { verified: string | null; seen?: boolean }>();

/** Remembers that `runId` was started by the first message of its conversation. */
export function noteFirstRun(runId: string, verified: string | null): void {
  firstRuns.set(runId, { verified });
  for (const oldest of firstRuns.keys()) {
    if (firstRuns.size <= MAX_FOLLOWED) break;
    firstRuns.delete(oldest);
  }
}

/** The conversation showed how the run ended, or its failure was put away: there is nothing left to tell. A cut stream alone is no end. */
export function seeFirstRun(runId: string | undefined): void {
  const noted = runId && firstRuns.get(runId);
  if (noted) noted.seen = true;
}

/** `firstRun` of a run whose end its conversation did not show yet: it is still to be told, once. */
export function unseenFirstRun(runId: string | undefined): FollowedRun | undefined {
  return runId && !firstRuns.get(runId)?.seen ? firstRun(runId) : undefined;
}

/** The run as its conversation's first turn, when this app started it so. */
export function firstRun(runId: string | undefined): FollowedRun | undefined {
  return runId && firstRuns.has(runId) ? { runId, after: null, by: "message" } : undefined;
}

keepUntilSignOut({
  keys: () => [...read().map(([key]) => key), ...[...firstRuns.values()].flatMap(({ verified }) => verified ?? [])],
  discard: (keys) => {
    write(read().filter(([key]) => !keys.includes(key)));
    for (const [runId, { verified }] of firstRuns) if (verified && keys.includes(verified)) firstRuns.delete(runId);
  },
});
// Whose the ones without a verified key are is not known, so they go with any account.
onSignOut(() => {
  for (const [runId, { verified }] of firstRuns) if (!verified) firstRuns.delete(runId);
});

/** A reply that ends a turn: words an agent wrote before using a tool, or a tool's files, are not one. */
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

/**
 * True when `history` surely holds the reply to `words`, the message sent from here that started the
 * run: it is the only question of the run's turn, and a reply ends that turn.
 */
export function questionAnswered(history: ChatMessage[], { after, by }: FollowedRun, words: string | undefined): boolean {
  const turn = rowsSince(history, after);
  const last = turn?.at(-1);
  if (by !== "message" || !words || !last || !isReply(last)) return false;
  const asked = turn?.filter((m) => m.author.kind !== "agent") ?? [];
  return asked.length === 1 && sameWords(asked[0]?.text ?? "") === sameWords(words);
}

/** True when `history` holds a question newer than the run's: how the run ended is no longer the last word. */
export function askedSince(history: ChatMessage[], { after }: FollowedRun): boolean {
  return (rowsSince(history, after) ?? []).filter((m) => m.author.kind !== "agent").length > 1;
}

/**
 * The person's own message the run answered, among `rows` as shown, or null when that is a guess:
 * the server may not store the message of a run that failed, and the one above it was answered.
 * It is null too when a setup card's answer, or a question not known here, started the run, and when
 * a whole reply is stored below the message.
 */
export function questionOf(rows: ChatMessage[], { after, by }: FollowedRun): string | null {
  if (by === "card" || by === "other") return null;
  // Not knowing where the turn begins, only the last row is surely unanswered.
  const turn = rowsSince(rows, after) ?? rows.slice(-1);
  const at = turn.findLastIndex((m) => m.author.kind !== "agent" && m.delivery !== "queued" && m.delivery !== "failed");
  if (turn.slice(at + 1).some((m) => isReply(m) && !m.interrupted)) return null;
  const asked = turn[at];
  return asked?.author.kind === "me" && asked.text.trim() ? asked.text : null;
}
