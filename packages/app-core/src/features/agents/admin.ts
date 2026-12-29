/**
 * Creating an agent and changing its tool rules, and the requests still waiting for a person.
 *
 * The server holds both writes for an approval and carries nothing out by itself: the same request,
 * with the approval's id and under the same key, does it. So each request is kept on this device,
 * from before it is first sent until it is carried out or forgotten: a restart, a lost answer or a
 * slow approver then costs nothing, and nothing is ever sent without a press. What is kept is what
 * the person typed about an agent (a name, a description, a budget, tool names), never a secret,
 * under their verified identity only, and signing that account out on purpose discards it.
 */
import type { AgentCreateBody, AgentToolsBody } from "@dewee/core";
import { relayCodeOf } from "@dewee/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useRuntime } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { useSession } from "../../shell/session";
import { keepUntilSignOut, useSignedOutCheck, useVerifiedKey } from "../conversation/verified-key";

/** What is sent, again and again, for one request: the write it is and its body as confirmed. */
export type AgentWrite = { kind: "create"; body: AgentCreateBody } | { kind: "tools"; agentId: string; body: AgentToolsBody };

export type AgentChange = AgentWrite & {
  /** The key of the person's one confirmed press. */
  key: string;
  /** The agent's name, to say what waits. */
  name: string;
  /** Absent while whether the server has the request is not known. */
  approval?: { id: string; deadline: string; denyOnly?: boolean };
};

/** Why a request was not carried out. */
export type ChangeProblem =
  /** It may or may not have happened; sending it again under its key is safe. */
  | "unknown"
  /** Nothing was sent. */
  | "held"
  /** The agent or the request changed since. */
  | "changed"
  | "forbidden"
  | "scope"
  | "off"
  | "gone"
  | "limited"
  | "invalid";

export type ChangeResult = { kind: "done" } | { kind: "pending" } | { kind: "problem"; problem: ChangeProblem };

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The approval a `202` answer names, or null for any other answer. */
export function parsePendingApproval(raw: unknown): AgentChange["approval"] | null {
  const a = isRec(raw) && isRec(raw.approval) ? raw.approval : null;
  if (!a || !str(a.approval_id)) return null;
  return { id: str(a.approval_id), deadline: str(a.decision_deadline), ...(a.deny_only === true ? { denyOnly: true } : {}) };
}

/** An agent's tool rules as a preview answers them. */
export interface ToolPolicy {
  profile: string;
  allow: string[];
  deny: string[];
  alsoAllow: string[];
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : []);

const policyOf = (v: unknown): ToolPolicy | null =>
  isRec(v) ? { profile: str(v.profile), allow: names(v.allow), deny: names(v.deny), alsoAllow: names(v.also_allow) } : null;

export interface ToolPreview {
  version: string;
  current: ToolPolicy;
  result: ToolPolicy;
}

export function parseToolPreview(raw: unknown): ToolPreview | null {
  if (!isRec(raw) || raw.validateOnly !== true) return null;
  const current = policyOf(raw.current);
  const result = policyOf(raw.result);
  return current && result && str(raw.version) ? { version: str(raw.version), current, result } : null;
}

// ── What waits, kept on this device ─────────────────────────────────────────

const STORE = "dewee:agent-changes";
const listeners = new Set<() => void>();
const NONE: AgentChange[] = [];

function read(): Record<string, AgentChange[]> {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage.getItem(STORE) ?? "{}");
    if (!isRec(raw)) return {};
    const out: Record<string, AgentChange[]> = {};
    for (const [owner, list] of Object.entries(raw)) {
      const kept = (Array.isArray(list) ? list : []).filter(
        (c): c is AgentChange =>
          isRec(c) &&
          !!str(c.key) &&
          typeof c.name === "string" &&
          isRec(c.body) &&
          (c.kind === "create" || (c.kind === "tools" && !!str(c.agentId))),
      );
      if (kept.length) out[owner] = kept;
    }
    return out;
  } catch {
    // No storage here, or not what this app wrote.
    return {};
  }
}

let snapshot: Record<string, AgentChange[]> | null = null;

function write(next: Record<string, AgentChange[]>): void {
  snapshot = next;
  try {
    if (Object.keys(next).length) globalThis.localStorage.setItem(STORE, JSON.stringify(next));
    else globalThis.localStorage.removeItem(STORE);
  } catch {
    // Storage is full or refused: the requests are then kept until the app closes.
  }
  for (const listener of listeners) listener();
}

const all = () => (snapshot ??= read());

function set(owner: string, list: AgentChange[]): void {
  const { [owner]: _, ...others } = all();
  write(list.length ? { ...others, [owner]: list } : others);
}

export function changesOf(owner: string | null): AgentChange[] {
  return (owner && all()[owner]) || NONE;
}

function keep(owner: string, change: AgentChange): void {
  const list = changesOf(owner);
  const at = list.findIndex((c) => c.key === change.key);
  set(owner, at < 0 ? [...list, change] : list.map((c, i) => (i === at ? change : c)));
}

export function forgetChange(owner: string, key: string): void {
  set(
    owner,
    changesOf(owner).filter((c) => c.key !== key),
  );
}

/** For tests: forget what was read, as a restart does. */
export function reloadChanges(): void {
  snapshot = null;
}

keepUntilSignOut({
  keys: () => Object.keys(all()),
  discard: (keys) => write(Object.fromEntries(Object.entries(all()).filter(([owner]) => !keys.includes(owner)))),
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== STORE && e.key !== null) return;
    snapshot = null;
    for (const listener of listeners) listener();
  });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// ── Sending ─────────────────────────────────────────────────────────────────

/** The keys being sent right now, app-wide, so one request is never out twice. */
const inFlight = new Set<string>();
const announce = () => {
  for (const listener of listeners) listener();
};

const PROBLEM_OF_CODE: Readonly<Record<string, ChangeProblem>> = {
  forbidden: "forbidden",
  scope_required: "scope",
  client_unavailable: "off",
  unsupported: "off",
  not_found: "gone",
  response_conflict: "changed",
  invalid_request: "invalid",
  rate_limited: "limited",
};

/**
 * The person's requests in this workspace and the one way to send them. Null without a verified
 * identity: nothing is then sent, since nothing could be kept for them.
 */
export function useAgentChanges() {
  const owner = useVerifiedKey("agent-changes");
  const signedOut = useSignedOutCheck(owner);
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  const workspace = useSession((s) => s.workspace?.id ?? "none");
  const changes = useSyncExternalStore(subscribe, () => changesOf(owner));
  const sending = useSyncExternalStore(subscribe, () => [...inFlight].join(" "));

  const send = useCallback(
    async (change: AgentChange): Promise<ChangeResult | undefined> => {
      if (!owner || signedOut() || inFlight.has(change.key)) return undefined;
      inFlight.add(change.key);
      const first = !changesOf(owner).some((c) => c.key === change.key);
      // Kept before it leaves, so that a lost answer or a closed app does not lose its key.
      keep(owner, change);
      try {
        const body = change.approval ? { ...change.body, approval_id: change.approval.id } : change.body;
        const raw = await transport.request(change.kind === "create" ? "agents.create" : "agents.tools.write", {
          ...(change.kind === "tools" ? { agentId: change.agentId } : {}),
          body,
          idempotencyKey: change.key,
        });
        if (signedOut()) return undefined;
        const approval = parsePendingApproval(raw);
        if (approval) {
          keep(owner, { ...change, approval });
          return { kind: "pending" };
        }
        if (!isRec(raw) || raw.ok !== true) return { kind: "problem", problem: "unknown" };
        forgetChange(owner, change.key);
        void queryClient.invalidateQueries({ queryKey: [workspace, "agents.list"] });
        void queryClient.invalidateQueries({ queryKey: [workspace, "agent.identity.get"] });
        return { kind: "done" };
      } catch (error) {
        const failed = classifyEffect(error, transport.state());
        const code = relayCodeOf(error) ?? "";
        const problem: ChangeProblem = failed.held ? "held" : (PROBLEM_OF_CODE[code] ?? "unknown");
        // A first press that was clearly refused, or never left, leaves nothing to keep.
        if (first && problem !== "unknown" && !signedOut()) forgetChange(owner, change.key);
        return { kind: "problem", problem };
      } finally {
        inFlight.delete(change.key);
        announce();
      }
    },
    [owner, signedOut, transport, queryClient, workspace],
  );

  const forget = useCallback(
    (key: string) => {
      if (owner) forgetChange(owner, key);
    },
    [owner],
  );

  const isSending = useCallback((key: string) => sending.split(" ").includes(key), [sending]);
  return { owner, changes, isSending, send, forget };
}
