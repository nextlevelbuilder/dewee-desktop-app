import type { Transport } from "@dewee/core";
import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { parseAgentList, parseAgentProfile, parseSkills, readFailure } from "./model";
import { parseQuota, parseUsageSummary } from "./usage-model";

/**
 * Typed reads for the agent and usage screens. Every key starts with the
 * workspace id so a workspace switch never shows the previous workspace's data,
 * and every payload is mapped from `unknown` at this boundary. A failed read is
 * retried once, and only when the shared classifier says retrying can help.
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

/** Longest server-requested wait worth sitting through automatically; a longer one is left to the person. */
const AUTO_RETRY_MAX_WAIT_MS = 5_000;

/**
 * Retry options for every read here: one automatic retry when the failure is
 * retryable, after the server's `retryAfterMs` when it sent one (and only when
 * that wait is short), otherwise after TanStack Query's default backoff.
 */
function readRetry(transport: Transport) {
  return {
    retry: (failures: number, err: unknown) => {
      if (failures >= 1) return false;
      const f = readFailure(err, transport.state());
      return f.retryable && (f.retryAfterMs ?? 0) <= AUTO_RETRY_MAX_WAIT_MS;
    },
    retryDelay: (failures: number, err: unknown) =>
      readFailure(err, transport.state()).retryAfterMs ?? Math.min(1000 * 2 ** failures, 30_000),
  };
}

export function useAgents() {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "agents.list"],
    ...readRetry(transport),
    queryFn: async () => parseAgentList(await transport.request("agents.list")),
  });
}

export function useAgentProfile(agentId: string | undefined) {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "agent.identity.get", agentId],
    enabled: Boolean(agentId),
    ...readRetry(transport),
    queryFn: async () => parseAgentProfile(await transport.request("agent.identity.get", { agentId }), agentId ?? ""),
  });
}

/**
 * Skills visible in the workspace. `skills.list` has no agent filter, so no
 * agent param is sent and the result must never be presented as one agent's
 * skills.
 */
export function useWorkspaceSkills() {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "skills.list"],
    ...readRetry(transport),
    queryFn: async () => parseSkills(await transport.request("skills.list")),
  });
}

export type UsagePeriod = "this-month" | "last-month";

/**
 * The `period` param is an unverified proposal, so only the demo fixtures
 * receive it; a real server is asked for its default (current) period.
 */
export function useUsageSummary(period: UsagePeriod) {
  const { transport, demo } = useRuntime();
  const ws = useScope();
  const sent: UsagePeriod = demo ? period : "this-month";
  return useQuery({
    queryKey: [ws, "usage.summary", sent],
    ...readRetry(transport),
    queryFn: async () => parseUsageSummary(await transport.request("usage.summary", demo ? { period } : undefined)),
  });
}

export function useQuotaUsage() {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "quota.usage"],
    ...readRetry(transport),
    queryFn: async () => parseQuota(await transport.request("quota.usage")),
  });
}
