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
  relayCodeOf,
  type SourceBinding,
  type TablePreset,
} from "@dewee/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { type ExternalTab, useAvailability, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { productsFor } from "./model";

/**
 * Typed reads and steps of the connected-source mini-apps. Every key starts with the
 * workspace id, so a workspace switch never shows the previous workspace's data, and every
 * answer is read from `unknown` at this boundary (`@dewee/core` sources). Nothing runs
 * unless `apps-business` is live and a workspace is active: no sample data is ever shown as real.
 */
const NO_WORKSPACE = "none";

export function useSourcesScope(): string {
  return useSession((s) => s.workspace?.id ?? NO_WORKSPACE);
}

export function useSourcesLive(): boolean {
  return useAvailability("apps-business") === "live";
}

function useReadsOn(): boolean {
  const live = useSourcesLive();
  const scope = useSourcesScope();
  return live && scope !== NO_WORKSPACE;
}

const statusKey = (ws: string) => [ws, "connectors.google.status"];

export function useBindings() {
  const { transport } = useRuntime();
  const on = useReadsOn();
  const queryKey = [useSourcesScope(), "sources.bindings.list"];
  const query = useQuery({
    queryKey,
    enabled: on,
    ...useReadRetry(queryKey),
    queryFn: async (ctx): Promise<SourceBinding[]> =>
      parseBindings(await transport.request("sources.bindings.list", undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

/** The person's Google connections. `poll` re-reads it while a sign-in is under way. */
export function useGoogleStatus(poll: boolean) {
  const { transport } = useRuntime();
  const on = useReadsOn();
  const queryKey = statusKey(useSourcesScope());
  const query = useQuery<GoogleStatus>({
    queryKey,
    enabled: on,
    refetchInterval: (q) => (poll && q.state.status !== "error" ? 3000 : false),
    ...useReadRetry(queryKey),
    queryFn: async (ctx): Promise<GoogleStatus> =>
      parseGoogleStatus(await transport.request("connectors.google.status", undefined, readRequest(ctx))),
  });
  return { ...query, queryKey };
}

export function useEvents(bindingId: string | undefined, range: { from: string; to: string }) {
  const { transport } = useRuntime();
  const queryKey = [useSourcesScope(), "sources.events.list", bindingId, range.from, range.to];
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
  const queryKey = [useSourcesScope(), "sources.rows.read", bindingId];
  const query = useQuery({
    queryKey,
    enabled: Boolean(bindingId),
    ...useReadRetry(queryKey),
    queryFn: async (ctx) =>
      parseRows(await transport.request("sources.rows.read", { bindingId, limit: 200 }, readRequest(ctx)), bindingId ?? ""),
  });
  return { ...query, queryKey };
}

/** A browser handoff opened from a click: a tab reserved in the click (web), else the system browser. */
interface Handoff {
  tab: ExternalTab | null;
}

/**
 * The steps of connecting Google, picking a spreadsheet and disconnecting. Each step is sent
 * once, never retried. `startConnect` and `startPick` must be called inside the person's click:
 * on the web they open the tab there and send it to the link once the server answers.
 */
export function useSourceSteps() {
  const { transport, openExternal, reserveExternal } = useRuntime();
  const queryClient = useQueryClient();
  const ws = useSourcesScope();
  const refresh = useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: statusKey(ws) }),
        queryClient.invalidateQueries({ queryKey: [ws, "sources.bindings.list"] }),
      ]),
    [queryClient, ws],
  );
  const show = (handoff: Handoff, url: string) => (handoff.tab ? handoff.tab.go(url) : openExternal(url));
  const connect = useMutation({
    mutationFn: async ({ need }: { need: GoogleProduct } & Handoff): Promise<BrowserHandoff> => {
      // Ask again for every product the person's own connection holds, so a new grant never drops one.
      const status = await queryClient
        .fetchQuery({
          queryKey: statusKey(ws),
          staleTime: 30_000,
          queryFn: async () => parseGoogleStatus(await transport.request("connectors.google.status")),
        })
        .catch(() => undefined);
      const own = status?.connections.find((c) => c.scope === "personal");
      return parseConnect(await transport.request("connectors.google.connect", { products: productsFor(need, own) }));
    },
    onSuccess: (handoff, vars) => show(vars, handoff.url),
    onError: (_e, vars) => vars.tab?.close(),
    onSettled: refresh,
  });
  const confirm = useMutation({
    mutationFn: async () => transport.request("connectors.google.confirm", {}),
    onSettled: refresh,
  });
  const cancel = useMutation({
    // Nothing left to cancel (it already ended, or this cancel raced the server's own expiry) is
    // the outcome the person asked for, not a failure to show.
    mutationFn: async () => {
      try {
        return await transport.request("connectors.google.cancel", {});
      } catch (error) {
        if (relayCodeOf(error) === "google_no_pending_connection") return { cancelled: true };
        throw error;
      }
    },
    onSettled: refresh,
  });
  const disconnect = useMutation({
    mutationFn: async () => transport.request("connectors.google.disconnect", {}),
    // Every read of this workspace's sources may have changed: read them all again.
    onSettled: () => queryClient.invalidateQueries({ queryKey: [ws] }),
  });
  const pick = useMutation({
    mutationFn: async ({ preset }: { preset: TablePreset } & Handoff) =>
      parsePick(await transport.request("connectors.google.sheets.pick", { name: preset, preset })),
    onSuccess: (handoff, vars) => show(vars, handoff.url),
    onError: (_e, vars) => vars.tab?.close(),
  });
  const reserve = () => reserveExternal?.() ?? null;
  const startConnect = (need: GoogleProduct, options?: { onSuccess?(handoff: BrowserHandoff): void }) =>
    connect.mutate({ need, tab: reserve() }, options);
  const startPick = (preset: TablePreset, options?: { onSuccess?(handoff: BrowserHandoff & { pickId: string }): void }) =>
    pick.mutate({ preset, tab: reserve() }, options);
  return { connect, startConnect, confirm, cancel, disconnect, pick, startPick, refresh };
}

/** A pick's progress, read every two seconds until it ends or a read fails. */
export function usePickStatus(pickId: string | undefined) {
  const { transport } = useRuntime();
  const queryKey = [useSourcesScope(), "connectors.google.sheets.pick.status", pickId];
  const query = useQuery<PickStatus>({
    queryKey,
    enabled: Boolean(pickId),
    ...useReadRetry(queryKey),
    refetchInterval: (q) => (q.state.status === "error" || (q.state.data && q.state.data.state !== "pending") ? false : 2000),
    queryFn: async (ctx): Promise<PickStatus> =>
      parsePickStatus(await transport.request("connectors.google.sheets.pick.status", { pickId }, readRequest(ctx))),
  });
  return { ...query, queryKey };
}
