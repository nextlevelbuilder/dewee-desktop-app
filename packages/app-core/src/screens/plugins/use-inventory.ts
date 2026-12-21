import type { InstalledKind } from "@dewee/core";
import { type QueryKey, useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import { recheckWhileHeld, useWithdrawal } from "../../shared/held-read";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { type ConnectorList, type InstalledList, parseConnectors, parseInstalled } from "./inventory";

/**
 * The Connectors screen's reads. Keys start with the workspace id, so a workspace switch never
 * shows the previous workspace's inventory. Each read is rechecked while open (every minute,
 * longer when the server asks for a longer wait, and when the page becomes visible again), is not
 * kept once closed, and is read even while the browser reports no network. A refusal or the group
 * switched off removes what it read from memory; a passing failure keeps it with a note.
 */
function useHeldRead<T>(queryKey: QueryKey, read: (signal: AbortSignal) => Promise<T>) {
  const query = useQuery<T>({
    queryKey,
    ...useReadRetry(queryKey),
    queryFn: ({ signal }) => read(signal),
    gcTime: 0,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: true,
    networkMode: "always",
  });
  const failure = useWithdrawal(query, queryKey);
  return {
    ...query,
    queryKey,
    failure,
    /** A refresh failed for a passing reason, once settled: what was read stays, marked. */
    stale: query.isRefetchError && query.fetchStatus === "idle" && query.data !== undefined,
  };
}

/** The workspace's MCP servers and channels. */
export function useConnectors() {
  const { transport } = useRuntime();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const queryKey = [ws, "connectors.list"];
  return useHeldRead<ConnectorList>(queryKey, async (signal) =>
    parseConnectors(await transport.request("connectors.list", undefined, readRequest({ signal, queryKey }))),
  );
}

/** The workspace's skills or its runtime's packages; each kind is its own read, refused on its own. */
export function useInstalled(kind: InstalledKind) {
  const { transport } = useRuntime();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const queryKey = [ws, "installed.list", kind];
  return useHeldRead<InstalledList>(queryKey, async (signal) =>
    parseInstalled(await transport.request("installed.list", { kind }, readRequest({ signal, queryKey })), kind),
  );
}
