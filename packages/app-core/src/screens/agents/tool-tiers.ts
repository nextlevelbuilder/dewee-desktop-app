/**
 * A tool policy as three states per tool or tool group. The server keeps an allow list, a deny
 * list and, on top of a profile, an also-allow list; "Profile decides" is a name in none of them.
 */
import type { AgentToolsBody } from "@dewee/core";
import type { ToolPolicy } from "../../features/agents/admin";
import type { adminMessages } from "./admin-messages";

export type Tier = "allowed" | "default" | "never";

type GroupLabel = Extract<keyof (typeof adminMessages)["en"], `group_${string}`>;

/** The server's built-in tool groups a person can choose in plain words. */
const GROUPS: ReadonlyMap<string, GroupLabel> = new Map(
  (["web", "fs", "runtime", "ui", "messaging", "sessions", "memory", "vault", "automation", "team"] as const).map((g) => [
    `group:${g}`,
    `group_${g}` as const,
  ]),
);

export function tierOf(policy: ToolPolicy, tool: string): Tier {
  if (policy.deny.includes(tool)) return "never";
  return policy.allow.includes(tool) || policy.alsoAllow.includes(tool) ? "allowed" : "default";
}

/** The rows to show: the built-in groups, then every other name the policy itself holds. */
export function capabilityNames(policy: ToolPolicy): { names: string[]; groups: ReadonlyMap<string, GroupLabel> } {
  const own = [...policy.allow, ...policy.alsoAllow, ...policy.deny];
  return { names: [...new Set([...GROUPS.keys(), ...own])], groups: GROUPS };
}

/** Whether the choices would take the last name off a non-empty allow list, which the server refuses. */
export function emptiesAllowList(policy: ToolPolicy, wanted: Readonly<Record<string, Tier>>): boolean {
  if (!policy.allow.length) return false;
  const stays = policy.allow.some((tool) => (wanted[tool] ?? "allowed") === "allowed");
  return !stays && !Object.values(wanted).includes("allowed");
}

/** The change that brings each chosen name to its state; names not chosen are left as they are. */
export function changeFor(policy: ToolPolicy, wanted: Readonly<Record<string, Tier>>): AgentToolsBody {
  const out: Required<
    Pick<AgentToolsBody, "allow_add" | "allow_remove" | "deny_add" | "deny_remove" | "also_allow_add" | "also_allow_remove">
  > = { allow_add: [], allow_remove: [], deny_add: [], deny_remove: [], also_allow_add: [], also_allow_remove: [] };
  for (const [tool, tier] of Object.entries(wanted)) {
    if (tier === tierOf(policy, tool)) continue;
    if (tier === "never") {
      // The server takes a denied name off the allow list by itself.
      out.deny_add.push(tool);
      if (policy.alsoAllow.includes(tool)) out.also_allow_remove.push(tool);
    } else if (tier === "allowed") {
      // An agent limited to an allow list gets it there (which also lifts a deny); any other gets
      // it on top of its profile.
      if (policy.allow.length) out.allow_add.push(tool);
      else {
        if (policy.deny.includes(tool)) out.deny_remove.push(tool);
        out.also_allow_add.push(tool);
      }
    } else {
      if (policy.deny.includes(tool)) out.deny_remove.push(tool);
      if (policy.allow.includes(tool)) out.allow_remove.push(tool);
      if (policy.alsoAllow.includes(tool)) out.also_allow_remove.push(tool);
    }
  }
  return Object.fromEntries(Object.entries(out).filter(([, list]) => list.length));
}
