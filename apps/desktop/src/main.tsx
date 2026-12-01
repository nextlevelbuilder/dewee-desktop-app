import { App, createRouter, createSignedOutParts, type Runtime, SignInAdapterProvider } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createDesktopSession, type DesktopSession } from "./desktop-session";
import { hostBridge, openUrl } from "./native";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

/** The native session, loaded before the first render; without one nobody is signed in. */
async function loadSession(): Promise<DesktopSession | null> {
  try {
    return await createDesktopSession(hostBridge);
  } catch (error) {
    console.error("Dewee could not load the native session", error);
    return null;
  }
}

// Development and beta builds show labelled demo data; stable builds sign in through
// the native host. The condition is a build-time constant, so stable bundles contain
// no demo module.
const demo = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";
const session = demo ? null : await loadSession();
const parts = demo
  ? (await import("@dewee/app-core/demo")).createDemoParts()
  : session
    ? { transport: session.transport, capabilities: session.capabilities }
    : createSignedOutParts("desktop");
const runtime: Runtime = {
  platform: "desktop",
  demo,
  ...parts,
  preferences: createPreferences(storage, detectLocale(navigator.languages)),
  openExternal: (url) => void openUrl(url),
};

const app = <App runtime={runtime} router={createRouter("hash")} />;
createRoot(document.getElementById("root")!).render(
  <StrictMode>{session ? <SignInAdapterProvider adapter={session.adapter}>{app}</SignInAdapterProvider> : app}</StrictMode>,
);
