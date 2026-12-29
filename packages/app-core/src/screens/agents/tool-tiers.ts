/**
 * A tool policy as a state per tool or tool group. The server keeps an allow list, a deny list and
 * an also-allow list. A deny always wins. A non-empty allow list blocks every name not on it, and a
 * listed name still passes only if the profile includes it; also-allow adds past both.
 */
import type { AgentToolsBody } from "@dewee/core";
import type { ToolPolicy } from "../../features/agents/admin";
import type { adminMessages } from "./admin-messages";

/**
 * `listed` is on the allow list under a profile that may leave it out; this client cannot tell.
 * `default` is in none of the lists.
 */
export type Tier = "allowed" | "listed" | "default" | "never";

type GroupLabel = Extract<keyof (typeof adminMessages)["en"], `group_${string}`>;

/** The server's built-in tool groups a person can choose in plain words. */
const GROUPS: ReadonlyMap<string, GroupLabel> = new Map(
  (["web", "fs", "runtime", "ui", "messaging", "sessions", "memory", "vault", "automation", "team"] as const).map((g) => [
    `group:${g}`,
    `group_${g}` as const,
  ]),
);

/**
 * The members of the server's built-in groups (`builtinToolGroups` in its `tools/policy.go`), so
 * that a group in a list is read as covering its tools. For display only: the server decides.
 */
const MEMBERS: Readonly<Record<string, readonly string[]>> = {
  "group:web": ["web_search", "web_fetch"],
  "group:fs": [
    "read_file",
    "write_file",
    "list_files",
    "search_files",
    "edit",
    "diff_preview",
    "apply_patch",
    "multi_edit",
    "checkpoint",
    "rollback",
  ],
  "group:runtime": ["exec", "wait"],
  "group:ui": ["browser", "computer", "AskUserQuestion"],
  "group:messaging": ["message", "human_handoff", "create_forum_topic", "list_group_members", "channel_inbox", "channel_broadcast"],
  "group:sessions": [
    "sessions_list",
    "sessions_history",
    "sessions_send",
    "spawn",
    "native_job",
    "native_task",
    "session_status",
    "session_tasks",
  ],
  "group:memory": ["memory_search", "memory_get", "memory_fact"],
  "group:vault": ["vault_search", "vault_read", "vault_save", "vault_share"],
  "group:automation": ["cron"],
  "group:team": ["team_tasks"],
};

/** `group:dewee` holds every built-in group above, and more, so only its own entry covers itself. */
const membersOf = (name: string): readonly string[] =>
  name === "group:dewee" ? [name, ...Object.values(MEMBERS).flat()] : (MEMBERS[name] ?? [name]);

function covers(list: readonly string[], tool: string): boolean {
  if (list.includes(tool)) return true;
  const held = new Set(list.flatMap(membersOf));
  return membersOf(tool).every((m) => held.has(m));
}

export function tierOf(policy: ToolPolicy, tool: string): Tier {
  if (covers(policy.deny, tool)) return "never";
  if (covers(policy.alsoAllow, tool)) return "allowed";
  if (!covers(policy.allow, tool)) return "default";
  return policy.profile === "" || policy.profile === "full" ? "allowed" : "listed";
}

/** The denied group that blocks `tool`, so that no choice about the tool alone can allow it. */
export function blockedBy(policy: ToolPolicy, tool: string): string | undefined {
  return policy.deny.find((entry) => entry !== tool && covers([entry], tool));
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
      // An agent limited to an allow list gets it there (which also lifts a deny). The list only
      // narrows its profile, so also-allow is what makes the tool usable, for every agent.
      if (policy.allow.length) out.allow_add.push(tool);
      else if (policy.deny.includes(tool)) out.deny_remove.push(tool);
      out.also_allow_add.push(tool);
    } else {
      if (policy.deny.includes(tool)) out.deny_remove.push(tool);
      if (policy.allow.includes(tool)) out.allow_remove.push(tool);
      if (policy.alsoAllow.includes(tool)) out.also_allow_remove.push(tool);
    }
  }
  return Object.fromEntries(Object.entries(out).filter(([, list]) => list.length));
}
