import { useQuery } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { shouldLoadDevices, toDeviceList } from "./devices";

/** Enrolled devices for the current workspace; read-only, never starts control. */
export function useDevices() {
  const { transport, demo } = useRuntime();
  const availability = useAvailability("devices");
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const enabled = shouldLoadDevices(availability, demo);
  const query = useQuery({
    queryKey: ["browser.device.list", workspaceId],
    queryFn: async () => toDeviceList(await transport.request("browser.device.list")),
    enabled,
  });
  return { ...query, enabled };
}
