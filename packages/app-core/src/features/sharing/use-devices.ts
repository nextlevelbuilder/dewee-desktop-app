import { useQuery } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { shouldLoadDevices, toDeviceList } from "./devices";

/**
 * Enrolled devices for the current principal and workspace; read-only, never starts
 * control. The cache key carries the connection kind, workspace and principal so a
 * workspace switch or a different account never reuses another scope's list.
 * (The runtime exposes no server identity yet; that is an integrator request.)
 * Retries follow the shared read rule (`useReadRetry`).
 */
export function useDevices() {
  const { transport, demo } = useRuntime();
  const availability = useAvailability("devices");
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  const enabled = shouldLoadDevices(availability, demo) && workspaceId !== null && principalId !== null;
  const queryKey = ["browser.device.list", transport.kind, workspaceId, principalId];
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => toDeviceList(await transport.request("browser.device.list", undefined, readRequest(ctx))),
    enabled,
    ...useReadRetry(queryKey),
  });
  return { ...query, queryKey, enabled, allowed: shouldLoadDevices(availability, demo) };
}
