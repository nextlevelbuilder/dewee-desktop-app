import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { useRuntime, useT } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { convMessages } from "./messages";
import { parseAgents, parseSessions, type WireAgent, type WireSession } from "./parse";
import { useConversationScope } from "./scope";
import type { AgentSummary, SessionSummary } from "./types";

/**
 * Agents the signed-in user can talk to (`agents.list`), parsed at the boundary. Missing
 * names get a localized neutral label at read time, so ids never appear as names and a
 * language switch never leaves stale labels in the cache.
 */
export function useAgents() {
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const t = useT(convMessages);
  const fallback = t("agentFallback");
  const select = useCallback((list: WireAgent[]): AgentSummary[] => list.map((a) => ({ id: a.id, name: a.name ?? fallback })), [fallback]);
  const queryKey = ["conversation", scope, "agents.list"];
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => parseAgents(await transport.request("agents.list", undefined, readRequest(ctx))),
    select,
    staleTime: 60_000,
    ...useReadRetry(queryKey),
    networkMode: "always",
  });
  // The key goes with the result so a Try again held in place belongs to this read.
  return { ...query, queryKey };
}

/** The user's agent conversations (`sessions.list`). */
export function useSessions(enabled = true) {
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const t = useT(convMessages);
  const fallback = t("untitled");
  const select = useCallback(
    (list: WireSession[]): SessionSummary[] => list.map((s) => ({ ...s, title: s.title ?? fallback })),
    [fallback],
  );
  const queryKey = ["conversation", scope, "sessions.list"];
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => parseSessions(await transport.request("sessions.list", undefined, readRequest(ctx))),
    select,
    enabled,
    ...useReadRetry(queryKey),
    networkMode: "always",
  });
  return { ...query, queryKey };
}
