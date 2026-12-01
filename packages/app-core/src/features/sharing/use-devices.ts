import { useQuery } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { classifyDeviceError, shouldLoadDevices, toDeviceList } from "./devices";

/**
 * Enrolled devices for the current principal and workspace; read-only, never starts
 * control. The cache key carries the connection kind, workspace and principal so a
 * workspace switch or a different account never reuses another scope's list.
 * (The runtime exposes no server identity yet; that is an integrator request.)
 */
export function useDevices() {
  const { transport, demo } = useRuntime();
  const availability = useAvailability("devices");
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  const enabled = shouldLoadDevices(availability, demo) && workspaceId !== null && principalId !== null;
  const query = useQuery({
    queryKey: ["browser.device.list", transport.kind, workspaceId, principalId],
    queryFn: async () => toDeviceList(await transport.request("browser.device.list")),
    enabled,
    // One automatic retry, only when the shared classifier says a read can succeed on a
    // second try (or no server answer arrived); an expired session, a lost membership, a
    // denial or an unreadable response would come back the same.
    retry: (count, error) => count < 1 && classifyDeviceError(error, transport.state()).retryable,
  });
  return { ...query, enabled, allowed: shouldLoadDevices(availability, demo) };
}
