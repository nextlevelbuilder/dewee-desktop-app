import {
  App,
  createRouter,
  createSignedOutParts,
  endAccountOnDevice,
  type Runtime,
  type SignedInAccount,
  SignInAdapterProvider,
} from "@dewee/app-core";
import { createPreferences, detectLocale, type PreferenceStorage } from "@dewee/core";
import { type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { type BffParts, browserNavigator, probeBff } from "./bff/bff-runtime";
import type { ChoiceStorage } from "./bff/bff-sign-in-adapter";
import { type BootView, startBoot } from "./bff/boot";
import { BootScreen, SignInNoticeBanner } from "./bff/boot-screen";
import { PageStopGate } from "./bff/page-stop";
import { NoticeStore, takeSignInReason } from "./bff/sign-in-notice";
import { connectWorkspaces } from "./bff/workspace-bridge";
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

/** The app, until another tab replaces this page's account or the BFF outdates the page. */
function Stoppable({
  adapter,
  endAccount,
  children,
}: {
  adapter: BffParts["adapter"];
  endAccount: (account: SignedInAccount) => void;
  children: ReactNode;
}) {
  return (
    <PageStopGate adapter={adapter} locale={preferences((s) => s.locale)} endAccount={endAccount}>
      {children}
    </PageStopGate>
  );
}

function Boot({ view }: { view: Exclude<BootView, { kind: "ready" }> }) {
  return <BootScreen view={view} locale={preferences((s) => s.locale)} />;
}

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

/** Mounts the app once, with the parts the BFF probe settled on. */
async function mount(bff: BffParts | null): Promise<void> {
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
    pwa,
  };
  // The shell's workspace menu switches through the BFF adapter.
  const stopWorkspaces = bff ? connectWorkspaces(bff.adapter) : () => {};
  const app = <App runtime={runtime} router={createRouter("browser")} />;
  const content = (
    <>
      {bff ? <SignInAdapterProvider adapter={bff.adapter}>{app}</SignInAdapterProvider> : app}
      <Notice />
    </>
  );
  // The previous account's session ends on this device: nothing of it is published to the shell again.
  const endAccount = (account: SignedInAccount) => {
    stopWorkspaces();
    endAccountOnDevice(account);
  };
  root.render(
    <StrictMode>
      {bff ? (
        <Stoppable adapter={bff.adapter} endAccount={endAccount}>
          {content}
        </Stoppable>
      ) : (
        content
      )}
    </StrictMode>,
  );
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
    mount(null).catch(startFailed);
    return;
  }
  startBoot({
    probe: (timeoutMs) => probeBff({ nav: browserNavigator(), timeoutMs, storage, notify: (r) => notices.show(r) }),
    show: (view) => (view.kind === "ready" ? void mount(view.bff).catch(startFailed) : showBoot(view)),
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
