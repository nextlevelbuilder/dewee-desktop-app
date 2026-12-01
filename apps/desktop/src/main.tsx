import { App, createDemoParts, createRouter, type Runtime } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { openUrl } from "./native";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// Until the native session lands (G1), the desktop build runs in labelled demo mode only.
const runtime: Runtime = {
  platform: "desktop",
  demo: true,
  ...createDemoParts(),
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void openUrl(url),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App runtime={runtime} router={createRouter("hash")} />
  </StrictMode>,
);
