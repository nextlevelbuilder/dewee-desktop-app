import type {
  ComputerCapability,
  ComputerEffect,
  ComputerNewRule,
  ComputerPolicy,
  ComputerPolicyChange,
  ComputerPreset,
} from "@dewee/core";

/** A choice for one capability: an effect of its own, or whatever the preset says. */
export type CapabilityChoice = ComputerEffect | "default";

/** The person's unsaved edits, kept as edits: what is saved can be read again under them. */
export interface PolicyDraft {
  preset?: ComputerPreset;
  capabilities: Partial<Record<ComputerCapability, CapabilityChoice>>;
  added: readonly ComputerNewRule[];
  removed: readonly string[];
}

export const EMPTY_DRAFT: PolicyDraft = { capabilities: {}, added: [], removed: [] };

/** The preset on screen. A policy the server cannot read is replaced, so it starts from the recommended one. */
export function presetOf(policy: ComputerPolicy, draft: PolicyDraft): ComputerPreset {
  return draft.preset ?? (policy.unreadable ? "adaptive" : policy.preset);
}

export function choiceOf(policy: ComputerPolicy, draft: PolicyDraft, capability: ComputerCapability): CapabilityChoice {
  return draft.capabilities[capability] ?? policy.overrides[capability] ?? "default";
}

const RULE_KEYS = ["effect", "agent_id", "device_id", "resource", "capability", "action", "risk"] as const;

function sameRule(a: ComputerNewRule, b: ComputerNewRule): boolean {
  return RULE_KEYS.every((key) => a[key] === b[key]);
}

/** The added rules that are not saved already, such as after a save whose answer was lost. */
export function newRules(policy: ComputerPolicy, draft: PolicyDraft): ComputerNewRule[] {
  return draft.added.filter((rule) => !policy.rules.some((saved) => !draft.removed.includes(saved.id) && sameRule(saved, rule)));
}

/** What saving the draft sends: only what differs from what is saved, or null when nothing does. */
export function changeOf(policy: ComputerPolicy, draft: PolicyDraft): ComputerPolicyChange | null {
  const change: ComputerPolicyChange = {};
  const preset = presetOf(policy, draft);
  if (policy.unreadable || preset !== policy.preset) change.preset = preset;
  const capabilities = Object.entries(draft.capabilities).filter(
    ([name, choice]) => choice !== (policy.overrides[name as ComputerCapability] ?? "default"),
  );
  if (capabilities.length) change.capabilities = Object.fromEntries(capabilities);
  const added = newRules(policy, draft);
  if (added.length) change.add_rules = added;
  const removed = draft.removed.filter((id) => policy.rules.some((rule) => rule.id === id));
  if (removed.length) change.remove_rules = [...removed];
  return Object.keys(change).length ? change : null;
}

/** How many rules the policy would hold once the draft is saved. */
export function ruleCount(policy: ComputerPolicy, draft: PolicyDraft): number {
  return policy.rules.filter((rule) => !draft.removed.includes(rule.id)).length + newRules(policy, draft).length;
}

/**
 * Apps people most often keep agents out of, by macOS bundle identifier. Anything else is typed
 * as its identifier. A shared folder is only named by an id of the device that shares it, so a
 * folder rule is shown here but added from the command line.
 */
export const MAC_APPS: readonly (readonly [id: string, name: string])[] = [
  ["com.apple.Passwords", "Passwords"],
  ["com.apple.keychainaccess", "Keychain Access"],
  ["com.1password.1password", "1Password"],
  ["com.apple.systempreferences", "System Settings"],
  ["com.apple.Terminal", "Terminal"],
  ["com.apple.mail", "Mail"],
  ["com.apple.MobileSMS", "Messages"],
  ["com.apple.Safari", "Safari"],
  ["com.google.Chrome", "Google Chrome"],
];

/** The name of a listed app; app identifiers are matched without regard to case, as rules are. */
export function macAppName(id: string): string | undefined {
  return MAC_APPS.find(([app]) => app.toLowerCase() === id.toLowerCase())?.[1];
}
