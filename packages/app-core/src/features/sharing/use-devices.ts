import { RpcError } from "@dewee/core";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { type DeviceList, deviceRevokeAnswer, shouldLoadDevices, toDeviceList } from "./devices";

/** How often an open list of devices is read again while one of its computers is online. */
export const DEVICES_LIVE_RECHECK_MS = 15_000;

/** Only an online computer reports what waits on it; a list without one is not polled. */
function recheckOnlineComputers(query: { state: { data?: DeviceList; error: unknown } }): number | false {
  if (!query.state.data?.devices.some((d) => d.kind === "desktop" && d.online === true)) return false;
  const wait = query.state.error instanceof RpcError ? (query.state.error.retryAfterMs ?? 0) : 0;
  return Math.max(DEVICES_LIVE_RECHECK_MS, wait);
}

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
    ...(live ? { refetchInterval: recheckOnlineComputers, refetchIntervalInBackground: false, refetchOnWindowFocus: true } : {}),
    ...useReadRetry(queryKey),
  });
  return { ...query, queryKey, enabled, allowed: shouldLoadDevices(availability, demo) };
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
