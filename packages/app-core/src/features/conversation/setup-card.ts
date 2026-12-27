import { isSetupActionId, SETUP_OPTIONS_MAX, segmentText, withoutFileTokens } from "@dewee/core";
import { WireShapeError } from "./errors";

/** The one card contract this app reads (`dewee.ui-action.v1` on the Gateway). */
const SCHEMA = "dewee.ui-action.v1";

const KINDS = [
  "choice_request",
  "secret_request",
  "oauth_request",
  "permission_request",
  "install_request",
  "upload_request",
  "plan_review",
  "connection_test",
  "command_preview",
  "setup_progress",
  "handoff",
  "support_ticket_review",
  "pairing_request",
  "channel_claim",
] as const;
const STATUSES = ["pending", "resolved", "cancelled", "expired", "failed"] as const;

export type SetupCardKind = (typeof KINDS)[number];
export type SetupCardStatus = (typeof STATUSES)[number];

/**
 * What a card asks, for the kinds a person can answer here. It is read only from the workspace's
 * own list of cards (`setup.actions.list`), never from a streamed one, and only when every field of
 * it is known: a card with anything else in it is answered in the Dewee console.
 */
export type SetupAsk =
  | { kind: "choice_request"; options: SetupOption[]; multi: boolean; freeText: boolean; suggested: string[] }
  | { kind: "command_preview"; command: string; description: string; runnable: boolean }
  | { kind: "connection_test"; target: string }
  | { kind: "upload_request"; accept: string[]; maxBytes: number; multiple: boolean };

export interface SetupOption {
  id: string;
  label: string;
  description: string;
}

/** The answer a question holds, in the words its card offered. */
export interface SetupAnswer {
  picked: string[];
  text: string;
}

/**
 * A setup card as this app shows it. A streamed card (`parseSetupCard`) says what it is about,
 * never how to answer it: its payload (targets, commands, pairing codes, claim links) is not kept.
 * `supported: false` stands for a card of another version or shape, and holds nothing the card said.
 */
export type SetupCard = {
  id: string;
  /** The conversation it was shown in, as this app knows it: never read from the card. */
  sessionKey: string;
} & (
  | { supported: false }
  | {
      supported: true;
      kind: SetupCardKind;
      status: SetupCardStatus;
      title: string;
      body: string;
      expiresAt: number;
      ask?: SetupAsk;
      answer?: SetupAnswer;
      /** Why the last connection test failed, as the server's code; the card is still open. */
      testFailed?: string;
      /** The answer is stored, but the agent has not taken it yet. */
      owed?: true;
    }
);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | undefined => values.find((x) => x === v);
/**
 * Plain text of at most `max` characters, as the contract bounds it; undefined for anything else.
 * Control and bidi formatting characters go (`segmentText`), so a card's words cannot be reordered.
 */
const text = (v: unknown, max: number) =>
  typeof v === "string" && Array.from(v).length <= max
    ? withoutFileTokens(v)
        .split(/\r\n|[\n\r\u2028\u2029]/)
        .map(segmentText)
        .join("\n")
        .trim()
    : undefined;

/** The card in `raw`; one this app cannot read is `supported: false` under `fallbackId`. */
function readCard(raw: Rec, sessionKey: string, fallbackId: string): SetupCard {
  const id = isSetupActionId(raw.id) ? raw.id.toLowerCase() : undefined;
  const kind = oneOf(KINDS, raw.kind);
  const status = oneOf(STATUSES, raw.status);
  const title = text(raw.title, 120);
  const body = raw.body === undefined ? "" : text(raw.body, 1000);
  const expiresAt = typeof raw.expires_at === "string" ? Date.parse(raw.expires_at) : Number.NaN;
  if (raw.schema !== SCHEMA || !id || !kind || !status || !title || body === undefined || Number.isNaN(expiresAt)) {
    return { id: id ?? fallbackId, sessionKey, supported: false };
  }
  return { id, sessionKey, supported: true, kind, status, title, body, expiresAt };
}

/** The setup card a tool result's payload carries beside the tool's name; null when it carries none. */
export function parseSetupCard(payload: Record<string, unknown> | undefined, sessionKey: string): SetupCard | null {
  const raw = payload?.ui_action;
  // One without a readable id is told apart by the tool call it came with, so two such cards are both shown.
  return isRec(raw) ? readCard(raw, sessionKey, `call-${String(payload?.id ?? "")}`) : null;
}

const only = (v: Rec, ...fields: string[]) => Object.keys(v).every((k) => fields.includes(k));
const flag = (v: unknown) => v === undefined || typeof v === "boolean";
/** Optional text: "" when absent, undefined when it is there but is not text of at most `max`. */
const optional = (v: unknown, max: number) => (v === undefined ? "" : text(v, max));

function readChoice(p: Rec): SetupAsk | undefined {
  if (!only(p, "purpose", "options", "multi", "allow_free_text", "suggested") || !flag(p.multi) || !flag(p.allow_free_text)) return;
  if (!Array.isArray(p.options) || p.options.length === 0 || p.options.length > SETUP_OPTIONS_MAX) return;
  const options: SetupOption[] = [];
  for (const o of p.options) {
    if (!isRec(o) || !only(o, "id", "label", "description") || typeof o.id !== "string") return;
    const label = text(o.label, 80);
    const description = optional(o.description, 200);
    if (!/^[a-z0-9][a-z0-9_.:-]{0,63}$/.test(o.id) || !label || description === undefined || options.some((x) => x.id === o.id)) return;
    options.push({ id: o.id, label, description });
  }
  const multi = p.multi === true;
  const known = Array.isArray(p.suggested) ? options.map((o) => o.id).filter((id) => (p.suggested as unknown[]).includes(id)) : [];
  return {
    kind: "choice_request",
    options,
    multi,
    freeText: p.allow_free_text === true,
    suggested: multi || known.length === 1 ? known : [],
  };
}

/**
 * Control and format characters (bidi, zero-width), the separators that break a line, and the
 * characters drawn as nothing or as a blank (fillers such as U+3164, the empty Braille pattern).
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu;

/** One argument as a shell would take it, with every character a person could not see spelled out. */
function shellWord(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  if (arg.search(UNSEEN) < 0) return `'${arg.replaceAll("'", "'\\''")}'`;
  // The argument's own backslashes first, so that none of them reads as one of the escapes.
  const shown = arg
    .replaceAll("\\", "\\\\")
    .replace(UNSEEN, (c) => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
  return `$'${shown.replaceAll("'", "\\'")}'`;
}

function readCommand(p: Rec): SetupAsk | undefined {
  if (!only(p, "command", "description", "policy_class", "policy_outcome")) return;
  const description = optional(p.description, 300);
  const argv = p.command;
  if (description === undefined || !Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return;
  // A command shown only in part, or one the workspace's policy blocks, can be cancelled but not confirmed.
  const whole = argv.length > 0 && !argv.some((a) => a.endsWith("...[truncated]"));
  return {
    kind: "command_preview",
    command: argv.map(shellWord).join(" "),
    description,
    runnable: whole && (p.policy_outcome === undefined || (typeof p.policy_outcome === "string" && p.policy_outcome !== "blocked")),
  };
}

function readTest(p: Rec): SetupAsk | undefined {
  if (!only(p, "target", "step_id", "credential_ref") || !isRec(p.target)) return;
  const target = text(p.target.name, 200) || text(p.target.id, 200);
  return target ? { kind: "connection_test", target } : undefined;
}

function readUpload(p: Rec): SetupAsk | undefined {
  if (!only(p, "purpose", "accept", "max_bytes", "multiple") || !flag(p.multiple)) return;
  const accept = p.accept ?? [];
  if (!Array.isArray(accept) || !accept.every((a) => typeof a === "string" && /^[\w.+*/-]{1,100}$/.test(a))) return;
  if (typeof p.max_bytes !== "number" || !(p.max_bytes > 0)) return;
  return { kind: "upload_request", accept, maxBytes: p.max_bytes, multiple: p.multiple === true };
}

function readAsk(kind: SetupCardKind, payload: unknown): SetupAsk | undefined {
  if (!isRec(payload)) return;
  switch (kind) {
    case "choice_request":
      return readChoice(payload);
    case "command_preview":
      return readCommand(payload);
    case "connection_test":
      return readTest(payload);
    case "upload_request":
      return readUpload(payload);
  }
}

/** A question's stored answer in the words of its options; undefined when nothing of it can be read. */
function readAnswer(ask: SetupAsk | undefined, result: unknown): SetupAnswer | undefined {
  if (ask?.kind !== "choice_request" || !isRec(result)) return;
  const ids = Array.isArray(result.selected) ? result.selected : [];
  const picked = ask.options.filter((o) => ids.includes(o.id)).map((o) => o.label);
  const typed = text(result.free_text, 2000) ?? "";
  return picked.length || typed ? { picked, text: typed } : undefined;
}

/** A card of the conversation's list, and when it was made. */
export interface ListedCard {
  card: SetupCard;
  at?: number;
  /** When it was answered, once it was. */
  answeredAt?: number;
  /** It still waits for something, as far as the server says, whether or not this app can read it. */
  open: boolean;
}

/**
 * One card of the server's list or of an answer to one; null for something that is not a card of
 * `sessionKey` or that no answer could name.
 */
export function parseListedCard(raw: unknown, sessionKey: string): ListedCard | null {
  if (!isRec(raw) || !isSetupActionId(raw.id) || raw.session_key !== sessionKey) return null;
  const card = readCard(raw, sessionKey, raw.id);
  const at = typeof raw.created_at === "string" ? Date.parse(raw.created_at) : Number.NaN;
  const answeredAt = raw.status === "resolved" && typeof raw.resolved_at === "string" ? Date.parse(raw.resolved_at) : Number.NaN;
  // A card this app cannot read counts as open unless the server clearly says it is not.
  const over = raw.status === "resolved" || raw.status === "cancelled" || raw.status === "expired" || raw.status === "failed";
  const late = typeof raw.expires_at === "string" && Date.parse(raw.expires_at) <= Date.now();
  const made = {
    open: !over && !late,
    ...(Number.isNaN(at) ? {} : { at }),
    ...(Number.isNaN(answeredAt) ? {} : { answeredAt }),
  };
  if (!card.supported) return { card, ...made };
  const ask = readAsk(card.kind, raw.payload);
  const answer = card.status === "resolved" ? readAnswer(ask, raw.result) : undefined;
  const failed =
    card.kind === "connection_test" && card.status === "pending" && isRec(raw.result) && raw.result.ok === false
      ? typeof raw.result.error_class === "string"
        ? raw.result.error_class
        : ""
      : undefined;
  return {
    card: {
      ...card,
      ...(ask ? { ask } : {}),
      ...(answer ? { answer } : {}),
      ...(failed === undefined ? {} : { testFailed: failed }),
      ...(card.status === "resolved" && raw.continuation_owed === true ? { owed: true as const } : {}),
    },
    ...made,
  };
}

/** The cards of `setup.actions.list`, each once, how many the server listed, and whether it says it left older ones out. */
export function parseSetupList(raw: unknown, sessionKey: string): { cards: ListedCard[]; size: number; truncated: boolean } {
  if (!isRec(raw) || !Array.isArray(raw.actions)) throw new WireShapeError("setup.actions.list");
  const cards = new Map<string, ListedCard>();
  for (const item of raw.actions) {
    const listed = parseListedCard(item, sessionKey);
    // A closed card this app cannot read has nothing to say.
    if (listed && (listed.card.supported || listed.open)) cards.set(listed.card.id, listed);
  }
  return { cards: [...cards.values()], size: raw.actions.length, truncated: raw.truncated === true };
}

/** Whether a card still takes an answer: a closed one never opens again. */
export const isOpenCard = (card: SetupCard) => card.supported && card.status === "pending" && card.expiresAt > Date.now();

/** Kinds that can be answered in this app. */
export const ANSWERED_KINDS: ReadonlySet<SetupCardKind> = new Set<SetupCardKind>([
  "choice_request",
  "command_preview",
  "connection_test",
  "upload_request",
]);

/** Kinds that only show progress or a next step: while open, nothing in them waits for the person. */
export const INFO_KINDS: ReadonlySet<SetupCardKind> = new Set<SetupCardKind>(["setup_progress", "handoff"]);

/**
 * This conversation's page in the console at `origin` (`useConsoleOrigin`). Built only from the
 * signed-in session (`origin`, `workspaceId`) and the open conversation. Null while either is
 * missing, as in a demo.
 */
export function consoleChatUrl(origin: string | null, workspaceId: string | undefined, sessionKey: string): string | null {
  if (!origin || !workspaceId) return null;
  return `${origin}/workspaces/${encodeURIComponent(workspaceId)}/chat?${new URLSearchParams({ session: sessionKey })}`;
}

/**
 * A console link the server named for one card, or null unless it is on the console origin this
 * session already trusts (`useConsoleOrigin`): never another site, and never with credentials in it.
 */
export function trustedConsoleUrl(origin: string | null, raw: unknown): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a URL with a control character or a space in it is refused
  if (!origin || typeof raw !== "string" || raw.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.origin === origin && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
