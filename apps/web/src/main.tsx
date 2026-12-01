import { App, createRouter, createSignedOutParts, type Runtime } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// Sign-in is not available yet (G1). Development and beta builds show labelled demo
// data; stable builds start signed out and explain what is unavailable.
// The condition is a build-time constant, so stable bundles contain no demo module.
const demo = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";
const parts = demo ? (await import("@dewee/app-core/demo")).createDemoParts() : createSignedOutParts("web");
const runtime: Runtime = {
  platform: "web",
  demo,
  ...parts,
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App runtime={runtime} router={createRouter("browser")} />
  </StrictMode>,
);
