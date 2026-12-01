import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";

export type DemoSamples = typeof import("./demo-samples");

/**
 * Build-time constant, matching the app entries: stable builds fold it to false,
 * so the sample module below is dropped from the bundle entirely.
 */
const DEMO_BUILD: boolean = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";

const loadSamples: () => Promise<DemoSamples> = DEMO_BUILD
  ? () => import("./demo-samples")
  : () => Promise.reject(new Error("Demo samples are not part of this build"));

/**
 * UI-only sample data for features without an allowlisted method. Returns
 * `undefined` outside a demo runtime (render the explained state instead) and
 * `pending: true` while a demo build is still loading the samples.
 */
export function useDemoSamples(): { samples?: DemoSamples; pending: boolean } {
  const { demo } = useRuntime();
  const enabled = demo && DEMO_BUILD;
  const q = useQuery({ queryKey: ["demo-samples", "agents"], enabled, staleTime: Number.POSITIVE_INFINITY, queryFn: loadSamples });
  return { samples: enabled ? q.data : undefined, pending: enabled && q.isPending };
}
