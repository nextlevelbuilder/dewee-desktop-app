import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../../runtime";

export type ConversationSamples = typeof import("./demo-data");

/** "off": not a demo runtime, or a stable build that carries no samples. */
export type SamplesStatus = "off" | "pending" | "error" | "ready";

/**
 * Loads a demo-only sample module once per runtime. Callers pass a loader built behind
 * the inline build-time condition, so stable bundles never contain the module; a
 * runtime `demo` flag alone would still ship the data.
 */
export function useDemoSamples<T>(key: string, load: (() => Promise<T>) | undefined): { samples?: T; status: SamplesStatus } {
  const { demo } = useRuntime();
  const enabled = demo && load !== undefined;
  const q = useQuery({
    queryKey: ["demo-samples", key],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: () => (load ? load() : Promise.reject(new Error("Demo samples are not part of this build"))),
  });
  if (!enabled) return { status: "off" };
  if (q.data !== undefined) return { samples: q.data, status: "ready" };
  return { status: q.isError ? "error" : "pending" };
}

// Build-time constant in the same expression as the import: stable builds drop the module.
const loadConversationSamples = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? () => import("./demo-data") : undefined;

/** Sample rooms, people, threads and mini-app content for demo builds. */
export function useConversationSamples(): { samples?: ConversationSamples; status: SamplesStatus } {
  return useDemoSamples("conversation", loadConversationSamples);
}
