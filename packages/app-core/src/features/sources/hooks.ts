import {
  type BrowserHandoff,
  type GoogleProduct,
  type GoogleStatus,
  type PickStatus,
  parseBindings,
  parseConnect,
  parseEvents,
  parseGoogleStatus,
  parsePick,
  parsePickStatus,
  parseRows,
  type SourceBinding,
  type TablePreset,
} from "@dewee/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useAvailability, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";

/**
 * Typed reads and steps of the connected-source mini-apps. Every key starts with the
 * workspace id, so a workspace switch never shows the previous workspace's data, and every
 * answer is read from `unknown` at this boundary (`@dewee/core` sources). Nothing runs
 * unless `apps-business` is live: no sample data is ever shown as real.
 */
function useScope(): string {
  return useSession((s) => s.workspace?.id ?? "none");
}

export function useSourcesLive(): boolean {
  return useAvailability("apps-business") === "live";
}

export function useBindings() {
  const { transport } = useRuntime();
  const live = useSourcesLive();
  const queryKey = [useScope(), "sources.bindings.list"];
  const query = useQuery({
    queryKey,
    enabled: live,
    ...useReadRetry(queryKey),
    queryFn: async (ctx): Promise<SourceBinding[]> =>
      parseBindings(await transport.request("sources.bindings.list", undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/** The person's Google connections. `poll` re-reads it while a sign-in is under way. */
export function useGoogleStatus(poll: boolean) {
  const { transport } = useRuntime();
  const live = useSourcesLive();
  const queryKey = [useScope(), "connectors.google.status"];
  const query = useQuery({
    queryKey,
    enabled: live,
    refetchInterval: poll ? 3000 : false,
    ...useReadRetry(queryKey),
    queryFn: async (ctx): Promise<GoogleStatus> =>
      parseGoogleStatus(await transport.request("connectors.google.status", undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

export function useEvents(bindingId: string | undefined, range: { from: string; to: string }) {
  const { transport } = useRuntime();
  const queryKey = [useScope(), "sources.events.list", bindingId, range.from, range.to];
  const query = useQuery({
    queryKey,
    enabled: Boolean(bindingId),
    ...useReadRetry(queryKey),
    queryFn: async (ctx) =>
      parseEvents(await transport.request("sources.events.list", { bindingId, ...range, limit: 50 }, readRequest(ctx)), bindingId ?? ""),
  });
  return { ...query, queryKey };
}

export function useRows(bindingId: string | undefined) {
  const { transport } = useRuntime();
  const queryKey = [useScope(), "sources.rows.read", bindingId];
  const query = useQuery({
    queryKey,
    enabled: Boolean(bindingId),
    ...useReadRetry(queryKey),
    queryFn: async (ctx) =>
      parseRows(await transport.request("sources.rows.read", { bindingId, limit: 200 }, readRequest(ctx)), bindingId ?? ""),
  });
  return { ...query, queryKey };
}

/** The steps of connecting Google and picking a spreadsheet. Each step is sent once, never retried. */
export function useSourceSteps() {
  const { transport, openExternal } = useRuntime();
  const queryClient = useQueryClient();
  const ws = useScope();
  const refresh = useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: [ws, "connectors.google.status"] }),
        queryClient.invalidateQueries({ queryKey: [ws, "sources.bindings.list"] }),
      ]),
    [queryClient, ws],
  );
  const connect = useMutation({
    mutationFn: async (products: GoogleProduct[]): Promise<BrowserHandoff> => {
      const handoff = parseConnect(await transport.request("connectors.google.connect", { scope: "personal", products }));
      openExternal(handoff.url);
      return handoff;
    },
    onSettled: refresh,
  });
  const confirm = useMutation({
    mutationFn: async () => transport.request("connectors.google.confirm", { scope: "personal" }),
    onSettled: refresh,
  });
  const cancel = useMutation({
    mutationFn: async () => transport.request("connectors.google.cancel", { scope: "personal" }),
    onSettled: refresh,
  });
  const pick = useMutation({
    mutationFn: async (preset: TablePreset) => {
      const handoff = parsePick(await transport.request("connectors.google.sheets.pick", { scope: "personal", name: preset, preset }));
      openExternal(handoff.url);
      return handoff;
    },
  });
  return { connect, confirm, cancel, pick, refresh };
}

/** A pick's progress, read every two seconds until it ends. */
export function usePickStatus(pickId: string | undefined) {
  const { transport } = useRuntime();
  const queryKey = [useScope(), "connectors.google.sheets.pick.status", pickId];
  return useQuery<PickStatus>({
    queryKey,
    enabled: Boolean(pickId),
    refetchInterval: (q) => (q.state.data && q.state.data.state !== "pending" ? false : 2000),
    queryFn: async (ctx): Promise<PickStatus> =>
      parsePickStatus(await transport.request("connectors.google.sheets.pick.status", { pickId }, readRequest(ctx))),
  });
}
