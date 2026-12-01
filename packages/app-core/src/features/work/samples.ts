import { useEffect, useState } from "react";
import { useRuntime } from "../../runtime";

const cache = new Map<string, unknown>();
const inflight = new Map<string, Promise<unknown>>();

/**
 * Load a sample-data module for a demo runtime. The caller passes the loader with
 * the build-time condition written inline next to the dynamic `import()`:
 *
 *   useSamples("inbox", () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null))
 *
 * Stable builds fold that condition to `null`, so the sample module is not bundled;
 * the runtime `demo` flag additionally keeps samples off a real connection.
 */
export function useSamples<T>(key: string, load: () => Promise<T> | null): T | null {
  const { demo } = useRuntime();
  const [value, setValue] = useState<T | null>(() => (demo ? ((cache.get(key) as T | undefined) ?? null) : null));
  useEffect(() => {
    if (!demo || value !== null) return;
    let p = inflight.get(key) as Promise<T> | undefined;
    if (!p) {
      const started = load();
      if (!started) return;
      p = started.then((m) => {
        cache.set(key, m);
        return m;
      });
      inflight.set(key, p);
    }
    let active = true;
    p.then(
      (m) => active && setValue(m),
      (err: unknown) => console.error(`Sample data "${key}" failed to load`, err),
    );
    return () => {
      active = false;
    };
  }, [demo, key, load, value]);
  return demo ? value : null;
}

const loadWork = () => (import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1" ? import("./demo") : null);

/** Demo framing shared by the work screens (display names, refs, sample metrics). */
export function useWorkSamples() {
  return useSamples("work", loadWork);
}
