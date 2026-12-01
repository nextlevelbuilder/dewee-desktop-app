import { App, createDemoParts, createRouter, type Runtime } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// Until the web BFF session lands (G1), the web build runs in labelled demo mode only.
const runtime: Runtime = {
  platform: "web",
  demo: true,
  ...createDemoParts(),
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App runtime={runtime} router={createRouter("browser")} />
  </StrictMode>,
);
