import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { parseAgentList, parseAgentProfile, parseSkills } from "./model";
import { parseQuota, parseUsageSummary } from "./usage-model";

/**
 * Typed reads for the agent and usage screens. Every key starts with the
 * workspace id so a workspace switch never shows the previous workspace's data,
 * and every payload is mapped from `unknown` at this boundary. Retries follow the
 * shared read rule (`useReadRetry`).
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

export function useAgents() {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "agents.list"];
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseAgentList(await transport.request("agents.list", undefined, readRequest(ctx))),
  });
  // The key goes with the result so a Try again held in place belongs to this workspace's read.
  return { ...query, queryKey };
}

export function useAgentProfile(agentId: string | undefined) {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "agent.identity.get", agentId];
  const query = useQuery({
    queryKey,
    enabled: Boolean(agentId),
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseAgentProfile(await transport.request("agent.identity.get", { agentId }, readRequest(ctx)), agentId ?? ""),
  });
  return { ...query, queryKey };
}

/**
 * Skills visible in the workspace. `skills.list` has no agent filter, so no
 * agent param is sent and the result must never be presented as one agent's
 * skills.
 */
export function useWorkspaceSkills() {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "skills.list"];
  return useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseSkills(await transport.request("skills.list", undefined, readRequest(ctx))),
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
  const queryKey = [ws, "usage.summary", sent];
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseUsageSummary(await transport.request("usage.summary", demo ? { period } : undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

export function useQuotaUsage() {
  const { transport } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "quota.usage"];
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    queryFn: async (ctx) => parseQuota(await transport.request("quota.usage", undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}
