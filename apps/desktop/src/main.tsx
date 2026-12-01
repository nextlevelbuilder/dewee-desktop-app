import { App, createDemoParts, createRouter, createSignedOutParts, isDemoBuild, type Runtime } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { openUrl } from "./native";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// Sign-in is not available yet (G1). Development and beta builds show labelled demo
// data; stable builds start signed out and explain what is unavailable.
const demo = isDemoBuild(import.meta.env);
const runtime: Runtime = {
  platform: "desktop",
  demo,
  ...(demo ? createDemoParts() : createSignedOutParts("desktop")),
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void openUrl(url),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App runtime={runtime} router={createRouter("hash")} />
  </StrictMode>,
);
