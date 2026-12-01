import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";

export type SharingSamples = typeof import("./demo-samples");

/**
 * The build-time condition sits inline with the dynamic import, so stable builds
 * fold it to the rejecting branch and drop `demo-samples.ts` from the bundle.
 */
const loadSamples: (() => Promise<SharingSamples>) | null =
  import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? () => import("./demo-samples") : null;

/**
 * UI-only samples for screens without an allowlisted method. `samples` is undefined
 * outside a demo runtime or a demo build (render the explained state instead), and
 * `pending` is true while a demo build is still loading them.
 */
export function useSharingSamples(): { samples?: SharingSamples; pending: boolean; failed: boolean } {
  const { demo } = useRuntime();
  const enabled = demo && loadSamples !== null;
  const q = useQuery({
    queryKey: ["demo-samples", "sharing"],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => (loadSamples ? loadSamples() : Promise.reject(new Error("Demo samples are not part of this build"))),
  });
  return { samples: enabled ? q.data : undefined, pending: enabled && q.isPending, failed: enabled && q.isError };
}
