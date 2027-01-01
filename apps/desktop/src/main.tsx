import {
  App,
  ComputerUseBar,
  type ComputerUseHost,
  connectWorkspaces,
  createRouter,
  createSignedOutParts,
  guardFileDrops,
  type Runtime,
  RuntimeProvider,
  SignInAdapterProvider,
  type UpdaterHost,
} from "@dewee/app-core";
import { createPreferences, detectLocale, type Locale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { followAppMenu } from "./app-menu";
import { createAppViewWindowHost } from "./app-view-window";
import { createComputerUseHost, followWorkspace } from "./computer-use";
import { createDesktopDeepLinks } from "./deep-link";
import { createDesktopFileOpener } from "./desktop-file-opener";
import { createDesktopSession, type DesktopSession, loadAppViewOrigin } from "./desktop-session";
import { createDesktopDraftStore } from "./draft-store";
import { loadManagedServer } from "./managed-server";
import { hostBridge, openUrl } from "./native";
import { createServerTrustHost } from "./server-trust";
import { createUpdaterHost } from "./updater";
import { createUnsentReporter, onCloseRequested } from "./window-close";

const storage: PreferenceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};

// The window's native drop handling is off (`dragDropEnabled: false`), so the WebView would
// open a file dropped outside the composer in place of the app; the host's navigation guard
// refuses that too.
guardFileDrops();

/** The native session, loaded before the first render; without one nobody is signed in. */
async function loadSession(locale: () => Locale): Promise<DesktopSession | null> {
  try {
    return await createDesktopSession(hostBridge, locale);
  } catch (error) {
    console.error("Dewee could not load the native session", error);
    return null;
  }
}

/**
 * The host's Computer Use: shown whether or not someone is signed in (it then reads as off or
 * unavailable), and told the open workspace only while someone is.
 */
async function loadComputerUse(session: DesktopSession | null, locale: () => Locale): Promise<ComputerUseHost | null> {
  try {
    const host = await createComputerUseHost(hostBridge);
    if (session) followWorkspace(hostBridge, session.capabilities, (signal) => session.workspace(signal), locale);
    return host;
  } catch (error) {
    console.warn("Dewee went on without Computer Use", error);
    return null;
  }
}

/** The host's in-app updates; without them Settings says updates are not configured. */
async function loadUpdater(): Promise<UpdaterHost | null> {
  try {
    return await createUpdaterHost(hostBridge);
  } catch (error) {
    console.warn("Dewee went on without in-app updates", error);
    return null;
  }
}

async function boot(): Promise<void> {
  // Development builds (and CI checks built with VITE_DEWEE_DEMO=1) show labelled demo
  // data; stable and beta release builds sign in through the native host. The condition is
  // a build-time constant, so release bundles contain no demo module, and the host keeps
  // its session off in the same builds.
  const demo = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";
  const preferences = createPreferences(storage, detectLocale(navigator.languages));
  const session = demo ? null : await loadSession(() => preferences.getState().locale);
  // Mini-app views open only where the host serves their sandbox origin (Windows today),
  // and only in the host's separate view window, never in this page (#158).
  const appViewOrigin = await loadAppViewOrigin(hostBridge, window.location.origin);
  const appViewWindow = appViewOrigin ? createAppViewWindowHost(hostBridge) : null;
  // The organization's server policy, read by the host at start; a demo build keeps none.
  const managedServer = demo ? null : await loadManagedServer(hostBridge);
  // Demo builds keep no session, so they review no certificate.
  const serverTrust = demo ? null : createServerTrustHost(hostBridge, () => preferences.getState().locale, session?.certificateRefusal);
  const computerUse = await loadComputerUse(session, () => preferences.getState().locale);
  // Demo builds are never released, so they offer no updates.
  const updater = demo ? null : await loadUpdater();
  const parts = demo
    ? (await import("@dewee/app-core/demo")).createDemoParts()
    : session
      ? { transport: session.transport, capabilities: session.capabilities }
      : createSignedOutParts("desktop");
  const runtime: Runtime = {
    platform: "desktop",
    demo,
    ...parts,
    preferences,
    openExternal: (url) => void openUrl(url),
    // The conversation a `dewee://` link names; demo and signed-out builds follow none.
    ...(session && !demo ? { deepLinks: createDesktopDeepLinks(hostBridge) } : {}),
    // Drafts survive a restart only for a real sign-in; the host holds the key.
    ...(session && !demo ? { drafts: createDesktopDraftStore(hostBridge.invoke) } : {}),
    // Agent file links open through the native session only; demo and signed-out builds keep them text.
    ...(session && !demo ? { openAgentFile: createDesktopFileOpener(session.transport) } : {}),
    onCloseRequested,
    reportUnsent: createUnsentReporter(hostBridge.invoke),
    ...(appViewOrigin && appViewWindow ? { appViewOrigin, appViewWindow } : {}),
    ...(managedServer ? { managedServer } : {}),
    ...(serverTrust ? { serverTrust } : {}),
    ...(computerUse ? { computerUse } : {}),
    ...(updater ? { updater } : {}),
    // No `pwa`: the desktop app is installed and updated natively (`updater`), so install
    // and service-worker prompts stay hidden.
  };
  // The workspace menu and the offers to open another workspace, for as long as the page lives.
  if (session) connectWorkspaces(session.workspaces);
  const router = createRouter("hash");
  // Settings… (Cmd+,) in the macOS app menu opens the Settings screen. Without a native host
  // (a demo page in a plain browser) there is no menu to follow.
  followAppMenu(hostBridge.listen, (path) => void router.navigate(path)).catch((error: unknown) =>
    console.warn("Dewee could not follow the app menu", error),
  );
  const app = <App runtime={runtime} router={router} />;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      {session ? <SignInAdapterProvider adapter={session.adapter}>{app}</SignInAdapterProvider> : app}
      {/* Outside the app's screens: the Computer Use stop bar shows on every screen while it runs. */}
      {computerUse && (
        <RuntimeProvider runtime={runtime}>
          <ComputerUseBar host={computerUse} />
        </RuntimeProvider>
      )}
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
