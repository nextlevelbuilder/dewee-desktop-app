/**
 * The agent change routes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/agents…`) under the one rule every host applies: the web Worker
 * and the clients here, the desktop host in Rust (`auth/agent_changes.rs`). This module has no
 * imports, so the Worker can apply the same rule without bundling the rest of the core package.
 *
 * Served upstream, behind the `agents` scope, the server's agent controls switch and the
 * workspace's agents flag, for owners and admins only:
 * - `POST agents` creates an agent.
 * - `POST agents/{agent}/tools` changes its tool rules.
 * Both take an `Idempotency-Key` and answer 200 with the result, or 202 `{approval}`: nothing has
 * changed yet. Once a person approved it, the same body with `approval_id`, under the same key,
 * carries the change out. `validate_only` previews without an approval and changes nothing.
 *
 * The third write (`agents/{agent}/oversight`) is not relayed: nothing serves the current settings,
 * and setting them replaces them all.
 */

/** A tool or tool group name, as the upstream checks it. */
export const AGENT_TOOL_NAME = /^[A-Za-z0-9_.:*-]{1,128}$/;
/** An agent as the list names it: its key, or its UUID. */
const AGENT_REF = /^(?:[a-z0-9][a-z0-9_-]{0,63}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONE_SURROGATE = /\p{Cs}/u;

/** The sign-in scope the writes need. */
export const AGENTS_SCOPE = "agents";
export const AGENT_NAME_MAX = 100;
export const AGENT_EMOJI_MAX = 16;
export const AGENT_DESCRIPTION_MAX = 2000;
export const AGENT_BUDGET_CENTS_MAX = 100_000_000;
/** The upstream's most names in one list of a change, and its longest id or version. */
export const AGENT_TOOL_NAMES_MAX = 64;
const AGENT_TOKEN_MAX = 128;
/** The largest body read, as the upstream bounds it. */
export const AGENT_CHANGE_BODY_MAX = 16 * 1024;

export interface AgentCreateBody {
  name: string;
  emoji?: string;
  agent_description?: string;
  budget_monthly_cents?: number;
  validate_only?: boolean;
  approval_id?: string;
}

export const AGENT_TOOL_LISTS = ["allow_add", "allow_remove", "deny_add", "deny_remove", "also_allow_add", "also_allow_remove"] as const;

export type AgentToolsBody = Partial<Record<(typeof AGENT_TOOL_LISTS)[number], string[]>> & {
  expected_version?: string;
  validate_only?: boolean;
  approval_id?: string;
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (raw: Record<string, unknown>, keys: readonly string[]) => Object.keys(raw).every((k) => keys.includes(k));

const text = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && Array.from(v).length >= min && Array.from(v).length <= max && !CONTROL.test(v) && !LONE_SURROGATE.test(v);

/**
 * Whether a server check (`GET /api/client/v1/meta`) says the server knows the `agents` scope. The
 * check has no word of its own for it; a server that answers `supports.setup_actions`, on or off,
 * is newer than the scope. A server that does not know a scope refuses the whole sign-in naming it.
 */
export function serverKnowsAgentsScope(meta: unknown): boolean {
  return isRec(meta) && isRec(meta.supports) && typeof meta.supports.setup_actions === "boolean";
}

export function isAgentRef(v: unknown): v is string {
  return typeof v === "string" && AGENT_REF.test(v);
}

/** The optional fields both changes share, or false when one is out of bounds. */
function common(raw: Record<string, unknown>, out: { validate_only?: boolean; approval_id?: string }): boolean {
  const { validate_only, approval_id } = raw;
  if (validate_only !== undefined) {
    if (typeof validate_only !== "boolean") return false;
    out.validate_only = validate_only;
  }
  if (approval_id !== undefined) {
    if (!text(approval_id, 1, AGENT_TOKEN_MAX) || !approval_id.trim()) return false;
    out.approval_id = approval_id;
  }
  return true;
}

const CREATE_FIELDS = ["name", "emoji", "agent_description", "budget_monthly_cents", "validate_only", "approval_id"];

/** A create body built again from the fields this client sends, or null. */
export function agentCreateBody(raw: unknown): AgentCreateBody | null {
  if (!isRec(raw) || !only(raw, CREATE_FIELDS)) return null;
  const { name, emoji, agent_description, budget_monthly_cents } = raw;
  if (!text(name, 1, AGENT_NAME_MAX) || !name.trim()) return null;
  const out: AgentCreateBody = { name };
  if (emoji !== undefined) {
    if (!text(emoji, 0, AGENT_EMOJI_MAX)) return null;
    out.emoji = emoji;
  }
  if (agent_description !== undefined) {
    if (!text(agent_description, 0, AGENT_DESCRIPTION_MAX)) return null;
    out.agent_description = agent_description;
  }
  if (budget_monthly_cents !== undefined) {
    const n = budget_monthly_cents;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > AGENT_BUDGET_CENTS_MAX) return null;
    out.budget_monthly_cents = n;
  }
  return common(raw, out) ? out : null;
}

const TOOLS_FIELDS = [...AGENT_TOOL_LISTS, "expected_version", "validate_only", "approval_id"];

/** A tool rules body built again from the fields this client sends, or null. */
export function agentToolsBody(raw: unknown): AgentToolsBody | null {
  if (!isRec(raw) || !only(raw, TOOLS_FIELDS)) return null;
  const out: AgentToolsBody = {};
  for (const list of AGENT_TOOL_LISTS) {
    const names = raw[list];
    if (names === undefined) continue;
    if (!Array.isArray(names) || names.length > AGENT_TOOL_NAMES_MAX) return null;
    if (!names.every((n) => typeof n === "string" && AGENT_TOOL_NAME.test(n))) return null;
    out[list] = [...(names as string[])];
  }
  const { expected_version } = raw;
  if (expected_version !== undefined) {
    if (!text(expected_version, 1, AGENT_TOKEN_MAX) || !expected_version.trim()) return null;
    out.expected_version = expected_version;
  }
  return common(raw, out) ? out : null;
}
