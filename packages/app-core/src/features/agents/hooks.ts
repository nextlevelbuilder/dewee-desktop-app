import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { canRetry, parseAgentList, parseAgentProfile, parseSkills } from "./model";
import { parseQuota, parseUsageSummary } from "./usage-model";

/**
 * Typed reads for the agent and usage screens. Every key starts with the
 * workspace id so a workspace switch never shows the previous workspace's data,
 * and every payload is mapped from `unknown` at this boundary. A failed read is
 * retried once, and only when the error says retrying can help.
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

const retryOnce = (failures: number, err: unknown) => failures < 1 && canRetry(err);

export function useAgents() {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "agents.list"],
    retry: retryOnce,
    queryFn: async () => parseAgentList(await transport.request("agents.list")),
  });
}

export function useAgentProfile(agentId: string | undefined) {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "agent.identity.get", agentId],
    enabled: Boolean(agentId),
    retry: retryOnce,
    queryFn: async () => parseAgentProfile(await transport.request("agent.identity.get", { agentId }), agentId ?? ""),
  });
}

export function useAgentSkills(agentId: string | undefined) {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "skills.list", agentId],
    enabled: Boolean(agentId),
    retry: retryOnce,
    queryFn: async () => parseSkills(await transport.request("skills.list", { agentId })),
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
    retry: retryOnce,
    queryFn: async () => parseUsageSummary(await transport.request("usage.summary", demo ? { period } : undefined)),
  });
}

export function useQuotaUsage() {
  const { transport } = useRuntime();
  const ws = useScope();
  return useQuery({
    queryKey: [ws, "quota.usage"],
    retry: retryOnce,
    queryFn: async () => parseQuota(await transport.request("quota.usage")),
  });
}
