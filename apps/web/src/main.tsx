import {
  App,
  createRouter,
  createSignedOutParts,
  type ExternalTab,
  guardFileDrops,
  type Runtime,
  SignInAdapterProvider,
} from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createAgentFileOpener } from "./agent-file-opener";
import { bffApp } from "./bff/bff-app";
import { type BffParts, browserNavigator, probeBff } from "./bff/bff-runtime";
import type { ChoiceStorage } from "./bff/bff-sign-in-adapter";
import { type BootView, startBoot } from "./bff/boot";
import { BootScreen, SignInNoticeBanner } from "./bff/boot-screen";
import { NoticeStore, takeSignInReason } from "./bff/sign-in-notice";
import { createWebDraftStore } from "./draft-store";
import { createWebPwaHost } from "./pwa";

const storage: PreferenceStorage & ChoiceStorage = {
  get: (k) => window.localStorage.getItem(k),
  set: (k, v) => window.localStorage.setItem(k, v),
};
const preferences = createPreferences(storage, detectLocale(navigator.languages));

// The BFF's one-time sign-in reason is read and removed before the router sees the address.
const notices = new NoticeStore();
const reason = takeSignInReason(window.location, window.history);
if (reason) notices.show(reason);

function Notice() {
  return <SignInNoticeBanner store={notices} locale={preferences((s) => s.locale)} />;
}

const useLocale = () => preferences((s) => s.locale);

function Boot({ view }: { view: Exclude<BootView, { kind: "ready" }> }) {
  return <BootScreen view={view} locale={preferences((s) => s.locale)} />;
}

// A file dropped outside the composer must never open in place of the app.
guardFileDrops();

const root = createRoot(document.getElementById("root")!);
const showBoot = (view: Exclude<BootView, { kind: "ready" }>) =>
  root.render(
    <StrictMode>
      <Boot view={view} />
      <Notice />
    </StrictMode>,
  );

// Created first in `start`, before any await, so the browser's install offer is not missed.
let pwa: Runtime["pwa"];

// A deployed Worker BFF that offers sign-in replaces demo and signed-out parts. Without
// it, development and beta builds show labelled demo data; stable builds start signed out
// and explain what is unavailable. The demo condition is a build-time constant, so stable
// bundles contain no demo module.
const demoBuild = import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1";

/**
 * An empty tab opened inside the person's click, for a link that arrives after a server answer
 * (`Runtime.reserveExternal`). It opens without `noopener` so it can be sent on later, so the
 * opener is cut by hand at once; the link it gets is always checked by the caller first.
 */
function reserveTab(): ExternalTab | null {
  const tab = window.open("about:blank", "_blank");
  if (!tab) return null;
  try {
    tab.opener = null;
  } catch {
    // Some browsers do not let the opener be cleared; the tab is only ever sent to a checked link.
  }
  return {
    go(url) {
      if (tab.closed) {
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      tab.location.replace(url);
    },
    close() {
      if (!tab.closed) tab.close();
    },
  };
}

/** Mounts the app once, with the parts the BFF probe settled on. */
async function mount(bff: BffParts | null, appViewOrigin: string | null): Promise<void> {
  const parts = bff
    ? bff.parts
    : demoBuild
      ? await import("@dewee/app-core/demo").then((m) => m.createDemoParts()).catch(() => createSignedOutParts("web"))
      : createSignedOutParts("web");
  const runtime: Runtime = {
    platform: "web",
    demo: !bff && demoBuild,
    ...parts,
    preferences,
    openExternal: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
    reserveExternal: reserveTab,
    // Drafts survive a restart only for a real sign-in, and only where the browser can store them.
    ...(bff && typeof indexedDB !== "undefined" ? { drafts: createWebDraftStore() } : {}),
    // Agent file links open only through the BFF's file route; demo and signed-out builds keep them text.
    openAgentFile: bff ? createAgentFileOpener(parts.transport) : undefined,
    pwa,
    // Where views are served from: the Worker reports it in `/bff/session`, signed in or not
    // (`DEWEE_CHAT_APP_VIEW_ORIGIN`); the dev server serves its own. Null keeps views off.
    appViewOrigin: appViewOrigin ?? undefined,
  };
  const app = <App runtime={runtime} router={createRouter("browser")} />;
  const content = (
    <>
      {bff ? <SignInAdapterProvider adapter={bff.adapter}>{app}</SignInAdapterProvider> : app}
      <Notice />
    </>
  );
  // Signed in through the BFF: the workspace menu, the watch on other tabs and the page stop.
  root.render(<StrictMode>{bff ? bffApp(bff, content, { useLocale }) : content}</StrictMode>);
}

function startFailed(error: unknown): void {
  root.unmount();
  console.error("Dewee failed to start", error);
  document.getElementById("root")!.textContent =
    detectLocale(navigator.languages) === "vi"
      ? "Không khởi động được Dewee. Hãy tải lại trang để thử lại."
      : "Dewee couldn't start. Reload the page to try again.";
}

function start(): void {
  // A failure here shows the start-up error instead of a blank page.
  pwa = createWebPwaHost();
  showBoot({ kind: "loading" });
  if (import.meta.env.DEV) {
    mount(null, import.meta.env.VITE_DEWEE_APP_VIEW_ORIGIN ?? null).catch(startFailed);
    return;
  }
  startBoot({
    probe: (timeoutMs) => probeBff({ nav: browserNavigator(pwa), timeoutMs, storage, notify: (r) => notices.show(r) }),
    show: (view) => (view.kind === "ready" ? void mount(view.bff, view.appViewOrigin).catch(startFailed) : showBoot(view)),
    onOnline(listener) {
      window.addEventListener("online", listener);
      return () => window.removeEventListener("online", listener);
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    setTimer(fn, ms) {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  });
}

try {
  start();
} catch (error) {
  startFailed(error);
}
