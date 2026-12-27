import { lastMonthUsageRange, usageDaysRange } from "@dewee/core";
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

/** The Usage screen's period: this or last UTC calendar month, or chosen UTC days (`YYYY-MM-DD`, both included). */
export type UsagePeriod = { kind: "this-month" } | { kind: "last-month" } | { kind: "custom"; first: string; last: string };

/**
 * The `usage.summary` params of a period. This month sends none, so the transport asks for the
 * current UTC month up to now; last month and chosen days send `{from, to}` as the relay takes
 * them (`to` exclusive). Chosen days that name no range give `null`: nothing is read. The demo
 * fixtures take `{period}` and know only the two months, so chosen days read nothing there.
 */
export function usagePeriodParams(period: UsagePeriod, demo: boolean, now: Date = new Date()): Record<string, string> | undefined | null {
  if (period.kind === "custom") return demo ? null : (usageDaysRange(period.first, period.last) ?? null);
  if (demo) return { period: period.kind };
  return period.kind === "last-month" ? lastMonthUsageRange(now) : undefined;
}

/**
 * The period's usage. The key names the period, never the moment it was read, so "this month"
 * stays one entry while its end moves with the clock. `rereadOnShow` reads it again when the page
 * becomes visible again, for a screen left open for hours (Home).
 */
export function useUsageSummary(period: UsagePeriod, { rereadOnShow = false }: { rereadOnShow?: boolean } = {}) {
  const { transport, demo } = useRuntime();
  const ws = useScope();
  const queryKey = [ws, "usage.summary", period.kind === "custom" ? `custom:${period.first}..${period.last}` : period.kind];
  const query = useQuery({
    queryKey,
    ...useReadRetry(queryKey),
    enabled: usagePeriodParams(period, demo) !== null,
    ...(rereadOnShow ? { refetchOnWindowFocus: true } : {}),
    queryFn: async (ctx) =>
      parseUsageSummary(await transport.request("usage.summary", usagePeriodParams(period, demo) ?? undefined, readRequest(ctx))),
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
