import { App, createRouter, createSignedOutParts, type Runtime } from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { openUrl } from "./native";
import { onCloseRequested } from "./window-close";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

async function boot(): Promise<void> {
  // Sign-in is not available yet (G1). Development and beta builds show labelled demo
  // data; stable builds start signed out and explain what is unavailable.
  // The condition is a build-time constant, so stable bundles contain no demo module.
  const demo = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";
  const parts = demo ? (await import("@dewee/app-core/demo")).createDemoParts() : createSignedOutParts("desktop");
  const runtime: Runtime = {
    platform: "desktop",
    demo,
    ...parts,
    preferences: createPreferences(storage, detectLocale(navigator.languages)),
    openExternal: (url) => void openUrl(url),
    onCloseRequested,
    // No `pwa`: the desktop app is installed and updated natively, so install and
    // service-worker prompts stay hidden.
  };
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App runtime={runtime} router={createRouter("hash")} />
    </StrictMode>,
  );
}

boot().catch((error: unknown) => {
  console.error("Dewee failed to start", error);
  document.getElementById("root")!.textContent =
    detectLocale(navigator.languages) === "vi"
      ? "Không khởi động được Dewee. Hãy mở lại ứng dụng."
      : "Dewee couldn't start. Quit and open it again.";
});
