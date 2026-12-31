import { RpcError } from "@dewee/core";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { readFailure } from "../../shared/read-failure";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { deviceRevokeAnswer, shouldLoadDevices, toDeviceList } from "./devices";

/** How often an open list of devices is read again while one of its computers is online. */
export const DEVICES_LIVE_RECHECK_MS = 15_000;

/** The cache key of one scope's device list: connection kind, workspace and principal. */
function devicesKey(kind: string, workspaceId: string | null, principalId: string | null) {
  return ["browser.device.list", kind, workspaceId, principalId] as const;
}

/**
 * Enrolled devices for the current principal and workspace; read-only, never starts
 * control. The cache key carries the connection kind, workspace and principal so a
 * workspace switch or a different account never reuses another scope's list.
 * (The runtime exposes no server identity yet; that is an integrator request.)
 * Retries follow the shared read rule (`useReadRetry`); an offline read fails with a retry
 * instead of waiting without a word.
 *
 * `live` is for the screen that shows what each computer is doing: the list is read again on a
 * timer while the page is visible and an online computer is in it, and when the page is shown again.
 * A timed read that may work next time leaves the list as it is (`stale`); any other failure is
 * handed to the list's own read, which explains it.
 */
export function useDevices({ live = false }: { live?: boolean } = {}) {
  const { transport, demo } = useRuntime();
  const availability = useAvailability("devices");
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  const enabled = shouldLoadDevices(availability, demo) && workspaceId !== null && principalId !== null;
  const queryKey = devicesKey(transport.kind, workspaceId, principalId);
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => toDeviceList(await transport.request("browser.device.list", undefined, readRequest(ctx))),
    enabled,
    networkMode: "always",
    refetchOnReconnect: true,
    ...useReadRetry(queryKey),
  });
  const queryClient = useQueryClient();
  // A query of its own, so that its failure is not the list's: a re-read nobody asked for must
  // not replace what the person is reading with an error.
  const timed = useQuery({
    queryKey: [...queryKey, "timed"],
    queryFn: async ({ signal }) => {
      try {
        const next = toDeviceList(await transport.request("browser.device.list", undefined, { signal }));
        // A removal that cancelled this read has a newer answer on the way.
        if (!signal.aborted) queryClient.setQueryData(queryKey, next);
        return null;
      } catch (error) {
        if (!signal.aborted && !readFailure(error, transport.state()).retryable) {
          void queryClient.invalidateQueries({ queryKey, exact: true });
        }
        throw error;
      }
    },
    // Only an online computer reports what waits on it; a list without one is not polled.
    enabled: live && enabled && query.data?.devices.some((d) => d.kind === "desktop" && d.online === true) === true,
    // The list was just read, so the first timed read waits its turn.
    initialData: null,
    staleTime: DEVICES_LIVE_RECHECK_MS,
    gcTime: 0,
    retry: false,
    networkMode: "always",
    refetchInterval: (q) => Math.max(DEVICES_LIVE_RECHECK_MS, q.state.error instanceof RpcError ? (q.state.error.retryAfterMs ?? 0) : 0),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });
  return { ...query, queryKey, enabled, allowed: shouldLoadDevices(availability, demo), stale: timed.isError };
}

export interface DeviceRevokeRequest {
  deviceId: string;
  /** One per person's revoke action; the same key is sent again on that action's Try again. */
  idempotencyKey: string;
}

/**
 * Ends one device's enrolment, with every grant on it. The same rules as a grant's revoke
 * (`useRevokeGrant`): never optimistic, never retried automatically, and done only when the
 * server returns this device as revoked; on every outcome the devices and the grants are read
 * again.
 */
export function useRevokeDevice() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  return useMutation({
    mutationKey: ["devices.revoke", transport.kind, workspaceId, principalId],
    retry: false,
    // Send now or fail now: a paused revoke would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: async ({ deviceId, idempotencyKey }: DeviceRevokeRequest) =>
      deviceRevokeAnswer(await transport.request("devices.revoke", { deviceId, idempotencyKey }), deviceId),
    onSettled: () => {
      const done = Promise.all([
        qc.invalidateQueries({ queryKey: devicesKey(transport.kind, workspaceId, principalId) }),
        qc.invalidateQueries({ queryKey: ["devices.grants.list", transport.kind, workspaceId, principalId] }),
      ]);
      return onlineManager.isOnline() ? done : undefined;
    },
  });
}
