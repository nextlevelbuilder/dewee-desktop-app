/**
 * The workspace Computer Use policy of the first-party client contract
 * (`GET` and `PUT /api/client/v1/workspaces/{id}/computer/policy`), under the one rule every host
 * applies: the web Worker and the clients here, the desktop host in Rust
 * (`auth/computer_policy.rs`). This module has no imports, so the Worker can apply the same rule
 * without bundling the rest of the core package.
 *
 * Served behind the `workspace_controls` scope, for the workspace owner or an admin only; a change
 * also needs the `computer_policy` scope. There is no version: a change states only what it changes,
 * and the server validates it.
 */

/**
 * The scope of changing the policy, a consent of its own: the server takes it only together with
 * `workspace_controls`, and a sign-in from before it can read the policy but not change it.
 */
export const COMPUTER_POLICY_SCOPE = "computer_policy";

/** True when the server's check says it knows `computer_policy`. */
export function serverKnowsComputerPolicyScope(meta: unknown): boolean {
  return (meta as { supports?: { computer_policy?: unknown } } | null | undefined)?.supports?.computer_policy === true;
}

export const COMPUTER_POLICY_BODY_MAX = 48 * 1024;
/** The most rules a workspace policy holds. */
export const COMPUTER_RULES_MAX = 50;

export const COMPUTER_PRESETS = ["adaptive", "strict", "session"] as const;
export type ComputerPreset = (typeof COMPUTER_PRESETS)[number];

export const COMPUTER_CAPABILITIES = ["screen", "input", "clipboard_read", "clipboard_write", "files_read", "files_write"] as const;
export type ComputerCapability = (typeof COMPUTER_CAPABILITIES)[number];

export type ComputerEffect = "allow" | "ask" | "deny";
export const COMPUTER_RISKS = ["low", "medium", "high"] as const;
export type ComputerRisk = (typeof COMPUTER_RISKS)[number];

const RULE_SELECTORS = ["agent_id", "device_id", "resource", "capability", "action", "risk"] as const;
type RuleSelector = (typeof RULE_SELECTORS)[number];

/** A rule narrows the policy for what it names; every selector it names must match. */
export type ComputerNewRule = { effect: "ask" | "deny" } & Partial<Record<RuleSelector, string>>;
export type ComputerRule = ComputerNewRule & { id: string };

export interface ComputerPolicy {
  preset: ComputerPreset;
  /** The capabilities set apart from the preset. */
  overrides: Partial<Record<ComputerCapability, ComputerEffect>>;
  /** What applies to each capability before rules narrow it. */
  capabilities: Record<ComputerCapability, ComputerEffect>;
  rules: ComputerRule[];
  /** The workspace's agents, to pick and read a rule's agent by name. */
  agents: { id: string; name: string }[];
  configured: boolean;
  /** The saved policy cannot be read, so everything is denied until it is saved again. */
  unreadable: boolean;
  /** On a write: whether the policy changed, which ends every live grant. */
  changed?: boolean;
}

export interface ComputerPolicyChange {
  preset?: ComputerPreset;
  /** `default` returns a capability to the preset. */
  capabilities?: Partial<Record<ComputerCapability, ComputerEffect | "default">>;
  add_rules?: ComputerNewRule[];
  remove_rules?: string[];
}

const TEXT_MAX = 300;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(v: unknown, options: readonly T[]): v is T =>
  typeof v === "string" && (options as readonly string[]).includes(v);
const text = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= TEXT_MAX;
const EFFECTS = ["allow", "ask", "deny"] as const;

/** A rule's effect and selectors, or null when it holds anything else: a condition is never dropped. */
function ruleOf(raw: Record<string, unknown>, also: readonly string[]): ComputerNewRule | null {
  if (Object.keys(raw).some((k) => k !== "effect" && !also.includes(k) && !(RULE_SELECTORS as readonly string[]).includes(k))) return null;
  if (raw.effect !== "ask" && raw.effect !== "deny") return null;
  const rule: ComputerNewRule = { effect: raw.effect };
  for (const key of RULE_SELECTORS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!text(value)) return null;
    rule[key] = value;
  }
  return rule;
}

function effectsOf<V extends string>(raw: unknown, values: readonly V[]): Partial<Record<ComputerCapability, V>> | null {
  if (!isRec(raw)) return null;
  const out: Partial<Record<ComputerCapability, V>> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!oneOf(name, COMPUTER_CAPABILITIES) || !oneOf(value, values)) return null;
    out[name] = value;
  }
  return out;
}

/** The server's answer, or null when this client cannot read all of it. */
export function parseComputerPolicy(raw: unknown): ComputerPolicy | null {
  if (!isRec(raw) || !oneOf(raw.preset, COMPUTER_PRESETS) || !Array.isArray(raw.rules) || !Array.isArray(raw.agents)) return null;
  const overrides = effectsOf(raw.overrides, EFFECTS);
  const capabilities = effectsOf(raw.capabilities, EFFECTS);
  if (!overrides || !capabilities || !COMPUTER_CAPABILITIES.every((c) => capabilities[c])) return null;
  const rules: ComputerRule[] = [];
  for (const entry of raw.rules) {
    if (!isRec(entry) || !text(entry.id)) return null;
    const rule = ruleOf(entry, ["id"]);
    if (!rule) return null;
    rules.push({ id: entry.id, ...rule });
  }
  const agents: ComputerPolicy["agents"] = [];
  for (const entry of raw.agents) {
    if (!isRec(entry) || !text(entry.id) || typeof entry.name !== "string") return null;
    agents.push({ id: entry.id, name: entry.name });
  }
  return {
    preset: raw.preset,
    overrides,
    capabilities: capabilities as ComputerPolicy["capabilities"],
    rules,
    agents,
    configured: raw.configured === true,
    unreadable: raw.unreadable === true,
    ...(typeof raw.changed === "boolean" ? { changed: raw.changed } : {}),
  };
}

/** A change body built again from the known fields, with at least one of them, or null. */
export function computerPolicyChange(raw: unknown): ComputerPolicyChange | null {
  if (!isRec(raw) || Object.keys(raw).some((k) => !["preset", "capabilities", "add_rules", "remove_rules"].includes(k))) return null;
  const out: ComputerPolicyChange = {};
  if (raw.preset !== undefined) {
    if (!oneOf(raw.preset, COMPUTER_PRESETS)) return null;
    out.preset = raw.preset;
  }
  if (raw.capabilities !== undefined) {
    const capabilities = effectsOf(raw.capabilities, [...EFFECTS, "default"] as const);
    if (!capabilities) return null;
    out.capabilities = capabilities;
  }
  if (raw.add_rules !== undefined) {
    if (!Array.isArray(raw.add_rules) || raw.add_rules.length > COMPUTER_RULES_MAX) return null;
    const rules: ComputerNewRule[] = [];
    for (const entry of raw.add_rules) {
      const rule = isRec(entry) ? ruleOf(entry, []) : null;
      if (!rule) return null;
      rules.push(rule);
    }
    out.add_rules = rules;
  }
  if (raw.remove_rules !== undefined) {
    if (!Array.isArray(raw.remove_rules) || raw.remove_rules.length > COMPUTER_RULES_MAX || !raw.remove_rules.every(text)) return null;
    out.remove_rules = [...raw.remove_rules];
  }
  return Object.keys(out).length ? out : null;
}
