import type { FeatureId } from "@dewee/core";
import { useQuery } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import type { AppsData } from "./types";

/**
 * Sample catalog loader. The build-time condition sits inline with the dynamic import so
 * stable builds fold it to the rejecting branch and never emit the sample chunk.
 */
const loadDemoAppsData: () => Promise<AppsData> =
  import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1"
    ? () => import("./demo").then((m) => m.demoAppsData)
    : () => Promise.reject(new Error("Demo data is not part of this build"));

/** The one query key for the apps data, shared by every screen that reads it. */
const APPS_DATA_KEY = ["apps", "demo-data"] as const;

/** Same build-time constant, for deciding whether a query may run at all. */
const DEMO_BUILD: boolean = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";

/**
 * Mini-app catalog, connector inventory and package reviews for a feature.
 *
 * No Gateway method in CLIENT_METHODS serves these yet, so only a demo build running a
 * demo runtime with the feature negotiated as `demo` has data. A `live` branch belongs
 * here, keyed on the same availability, once a signed-catalog or MCP inventory method lands.
 */
export function useAppsData(feature: FeatureId) {
  const { demo } = useRuntime();
  const availability = useAvailability(feature);
  const enabled = DEMO_BUILD && demo && availability === "demo";
  const query = useQuery({
    queryKey: APPS_DATA_KEY,
    queryFn: loadDemoAppsData,
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return { enabled, query, queryKey: APPS_DATA_KEY };
}
