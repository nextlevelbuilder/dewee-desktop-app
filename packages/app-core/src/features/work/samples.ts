import { useEffect, useState } from "react";
import { useRuntime } from "../../runtime";

const cache = new Map<string, unknown>();
const inflight = new Map<string, Promise<unknown>>();

export interface SampleState<T> {
  /** The sample module, or null outside a demo runtime or when it is unavailable. */
  data: T | null;
  /** True while a demo runtime is still loading the module; never true otherwise. */
  loading: boolean;
}

/**
 * Load a sample-data module for a demo runtime. The caller passes the loader with
 * the build-time condition written inline next to the dynamic `import()`:
 *
 *   useSamples("inbox", () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null))
 *
 * Stable builds fold that condition to `null`, so the sample module is not bundled;
 * the runtime `demo` flag additionally keeps samples off a real connection. A loader
 * that returns `null` or fails settles with no data, so callers never wait forever.
 */
export function useSampleState<T>(key: string, load: () => Promise<T> | null): SampleState<T> {
  const { demo } = useRuntime();
  const [state, setState] = useState<{ data: T | null; settled: boolean }>(() => {
    const cached = cache.get(key) as T | undefined;
    return { data: cached ?? null, settled: cached !== undefined };
  });
  useEffect(() => {
    if (!demo || state.settled) return;
    let p = inflight.get(key) as Promise<T> | undefined;
    if (!p) {
      const started = load();
      if (!started) {
        setState({ data: null, settled: true });
        return;
      }
      p = started.then((m) => {
        cache.set(key, m);
        return m;
      });
      // A failed load is dropped so a later mount can try again.
      p.catch(() => inflight.delete(key));
      inflight.set(key, p);
    }
    let active = true;
    p.then(
      (m) => active && setState({ data: m, settled: true }),
      (err: unknown) => {
        console.error(`Sample data "${key}" failed to load`, err);
        if (active) setState({ data: null, settled: true });
      },
    );
    return () => {
      active = false;
    };
  }, [demo, key, load, state.settled]);
  return demo ? { data: state.data, loading: !state.settled } : { data: null, loading: false };
}

/** Sample module for a demo runtime, or null (see `useSampleState`). */
export function useSamples<T>(key: string, load: () => Promise<T> | null): T | null {
  return useSampleState(key, load).data;
}

const loadWork = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

/** Demo framing shared by the work screens (display names, refs, sample metrics). */
export function useWorkSamples() {
  return useSamples("work", loadWork);
}
