/**
 * The setup action cards' routes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/actions…`) under the one rule every host applies: the web
 * Worker and the clients here, the desktop host in Rust (`auth/setup_actions.rs`). This module has
 * no imports, so the Worker can apply the same rule without bundling the rest of the core package.
 *
 * Served upstream, both behind the `actions` scope and the workspace's setup actions flag:
 * - `GET actions?session_key=&status=` answers `{actions: [...], truncated?: true}`: the cards of
 *   one conversation. This client always names the conversation, and `status` is `pending`,
 *   `resolved` or left out; the other values and the workspace's own cards (no `session_key`) are
 *   never asked for.
 * - `POST actions/{action_id}/respond` takes `{response: {...}}` and answers
 *   `{action, replayed, continuation?}`. It takes no `Idempotency-Key`: the same answer sent again
 *   gets the stored outcome, and a different one is a 409.
 *
 * A secret never travels here. A card that needs one is answered in the Dewee console (409
 * `console_required`), and `setupResponseOf` has no field that could carry one.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An option id: a machine code, as the upstream checks it. */
const OPTION_ID = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The statuses this client asks the list for by themselves, when the newest page may have left
 * cards out: `pending` for the ones still open, `resolved` for answers the agent has not got.
 */
export type SetupListStatus = "pending" | "resolved";
export const isSetupListStatus = (v: unknown): v is SetupListStatus => v === "pending" || v === "resolved";

/** The sign-in scope both routes need. */
export const SETUP_ACTIONS_SCOPE = "actions";
/** The relay code of a card that is finished in the console; `details.console_url` says where. */
export const CONSOLE_REQUIRED = "console_required";
/** The relay code of a refused hand-over (a turn naming a card's answer) that `details.reason` explains. */
export const HAND_OVER_CONFLICT = "conflict";
/**
 * The reasons beside it, and the only ones a host passes on: the agent has the answer, another
 * request is handing it over right now, or the card has nothing to hand over. A server that gives
 * none leaves an unknown conflict.
 */
export const HAND_OVER_REASONS: ReadonlySet<string> = new Set(["continuation_sent", "continuation_in_progress", "action_closed"]);
/** The upstream's longest session key in the list's query, in characters. */
export const SETUP_SESSION_KEY_MAX = 256;
/** The upstream's largest answer, in bytes of `response`. */
export const SETUP_RESPONSE_MAX = 8 * 1024;
/** The largest respond body read: `response` and its envelope. */
export const SETUP_RESPOND_BODY_MAX = SETUP_RESPONSE_MAX + 64;
/** The upstream's longest typed answer, in code points. */
export const SETUP_FREE_TEXT_MAX = 2000;
/** The upstream's most options on a question, so the most an answer can name. */
export const SETUP_OPTIONS_MAX = 12;
/** The upstream's most files in one answer, and its longest file reference. */
export const SETUP_FILES_MAX = 10;
export const SETUP_FILE_REF_MAX = 500;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether a server check (`GET /api/client/v1/meta`) says the server has setup action cards. A
 * server that does not know a scope refuses the whole sign-in naming it, so the hosts ask for
 * `actions` only when `supports.setup_actions` is exactly `true`.
 */
export function serverKnowsActionsScope(meta: unknown): boolean {
  return isRec(meta) && isRec(meta.supports) && meta.supports.setup_actions === true;
}

/** A card's id: a UUID in any case, never trimmed. */
export function isSetupActionId(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/** An answer as it is sent. Each kind of card takes its own fields; a connection test takes none. */
export interface SetupResponse {
  /** `choice_request`: the picked options' ids. */
  selected?: string[];
  /** `choice_request`: the typed answer. */
  free_text?: string;
  /** `command_preview`. */
  decision?: "confirm" | "cancel";
  /** `upload_request`: the references the upload answered with. */
  files?: string[];
}

const FIELDS = new Set(["selected", "free_text", "decision", "files"]);

const distinct = (v: unknown, max: number, valid: (s: string) => boolean): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.length <= max &&
  v.every((s) => typeof s === "string" && valid(s)) &&
  new Set(v as string[]).size === v.length;

/**
 * An answer built again from the known fields, or null when `raw` is not one this client sends: an
 * unknown field (a secret's above all), a field out of its bounds, the fields of two kinds at once,
 * or more than 8 KiB. The upstream checks the answer against its own card again.
 */
export function setupResponseOf(raw: unknown): SetupResponse | null {
  if (!isRec(raw) || Object.keys(raw).some((k) => !FIELDS.has(k))) return null;
  const { selected, free_text, decision, files } = raw;
  const out: SetupResponse = {};
  if (selected !== undefined) {
    if (!distinct(selected, SETUP_OPTIONS_MAX, (s) => OPTION_ID.test(s))) return null;
    out.selected = [...selected];
  }
  if (free_text !== undefined) {
    if (typeof free_text !== "string" || !free_text.trim() || LONE_SURROGATE.test(free_text)) return null;
    if (Array.from(free_text).length > SETUP_FREE_TEXT_MAX) return null;
    out.free_text = free_text;
  }
  const kinds = [out.selected ?? out.free_text, decision, files].filter((v) => v !== undefined).length;
  if (kinds > 1) return null;
  if (decision !== undefined) {
    if (decision !== "confirm" && decision !== "cancel") return null;
    out.decision = decision;
  }
  if (files !== undefined) {
    const valid = (s: string) => s.length > 0 && s.length <= SETUP_FILE_REF_MAX && !CONTROL.test(s) && !LONE_SURROGATE.test(s);
    if (!distinct(files, SETUP_FILES_MAX, valid)) return null;
    out.files = [...files];
  }
  return new TextEncoder().encode(JSON.stringify(out)).length <= SETUP_RESPONSE_MAX ? out : null;
}

/** A respond body as it is forwarded, or null: exactly `{response}`, under `setupResponseOf`. */
export function setupRespondBody(raw: unknown): { response: SetupResponse } | null {
  if (!isRec(raw) || Object.keys(raw).some((k) => k !== "response")) return null;
  const response = setupResponseOf(raw.response);
  return response && { response };
}
