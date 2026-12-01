import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";
import type { AppsData } from "./types";

async function loadDemoAppsData(): Promise<AppsData> {
  const mod = await import("./demo");
  return mod.demoAppsData;
}

/**
 * Mini-app catalog, connector inventory and package reviews.
 *
 * No Gateway method in CLIENT_METHODS serves these yet, so only a demo runtime has data:
 * the sample module is imported lazily and never loaded by a production runtime. When a
 * signed-catalog method lands, add the live branch here behind capability negotiation.
 */
export function useAppsData() {
  const { demo } = useRuntime();
  return useQuery({
    queryKey: ["apps", "demo-data"],
    queryFn: loadDemoAppsData,
    enabled: demo,
    staleTime: Number.POSITIVE_INFINITY,
  });
}
