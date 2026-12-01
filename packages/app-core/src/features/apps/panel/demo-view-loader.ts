/**
 * Sample view loader. The build-time condition sits inline with the dynamic import so
 * stable builds fold it to the rejecting branch and never emit the sample document.
 */
export const loadDemoView: () => Promise<typeof import("./demo-view")> =
  import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1"
    ? () => import("./demo-view")
    : () => Promise.reject(new Error("Demo data is not part of this build"));
