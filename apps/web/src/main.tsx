import { App, createRouter, createSignedOutParts, type Runtime, SignInAdapterProvider } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { browserNavigator, loadBffParts } from "./bff/bff-runtime";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// A deployed Worker BFF that offers sign-in replaces demo and signed-out parts. Without
// it, development and beta builds show labelled demo data; stable builds start signed out
// and explain what is unavailable. The demo condition is a build-time constant, so stable
// bundles contain no demo module.
const demoBuild = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";
const bff = import.meta.env.DEV ? null : await loadBffParts({ nav: browserNavigator() });
const parts = bff ? bff.parts : demoBuild ? (await import("@dewee/app-core/demo")).createDemoParts() : createSignedOutParts("web");
const demo = !bff && demoBuild;
const runtime: Runtime = {
  platform: "web",
  demo,
  ...parts,
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {bff ? (
      <SignInAdapterProvider adapter={bff.adapter}>
        <App runtime={runtime} router={createRouter("browser")} />
      </SignInAdapterProvider>
    ) : (
      <App runtime={runtime} router={createRouter("browser")} />
    )}
  </StrictMode>,
);
