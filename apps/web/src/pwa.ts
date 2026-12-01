import { registerSW } from "virtual:pwa-register";
import type { Runtime } from "@dewee/app-core";

type PwaHost = NonNullable<Runtime["pwa"]>;
type PwaSnapshot = ReturnType<PwaHost["getSnapshot"]>;

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const HINT_KEY = "dewee.pwa.installHintDismissed";
const ROLLBACK_KEY = "dewee.pwa.rollbackAt";
/** If an activated update has not taken control by then, fall back to the network version. */
const ACTIVATION_TIMEOUT_MS = 10_000;
/** Never reload from the network twice within this window (prevents reload loops). */
const ROLLBACK_GUARD_MS = 60_000;

function readFlag(storage: Storage | undefined, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeFlag(storage: Storage | undefined, key: string, value: string): void {
  try {
    storage?.setItem(key, value);
  } catch {
    /* storage unavailable (private mode): the flag lasts for this page only */
  }
}

function isStandalone(): boolean {
  return window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

function isIos(): boolean {
  const ua = navigator.userAgent;
  return /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
}

/**
 * Web/PWA install and update adapter. Create it before React renders so the browser's
 * one-time `beforeinstallprompt` event is not missed.
 *
 * Update and rollback: a new service worker waits until the user chooses Reload now (or
 * the next navigation after Later). If activation fails or the new worker does not take
 * control in time, the app unregisters the worker and reloads the current network
 * version; a session flag stops this from looping. Only the public app shell is cached.
 */
export function createWebPwaHost(): PwaHost {
  const listeners = new Set<() => void>();
  let deferred: BeforeInstallPromptEvent | null = null;
  let registration: ServiceWorkerRegistration | undefined;
  let snapshot: PwaSnapshot = {
    install: isStandalone() ? "installed" : isIos() ? "ios-manual" : "unsupported",
    installHintDismissed: readFlag(window.localStorage, HINT_KEY) === "1",
    updateReady: false,
  };
  const update = (patch: Partial<PwaSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const l of listeners) l();
  };

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    if (snapshot.install !== "installed") update({ install: "available" });
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    update({ install: "installed" });
  });

  const reloadFromNetwork = async () => {
    const last = Number(readFlag(window.sessionStorage, ROLLBACK_KEY) ?? 0);
    if (Date.now() - last < ROLLBACK_GUARD_MS) {
      window.location.reload();
      return;
    }
    writeFlag(window.sessionStorage, ROLLBACK_KEY, String(Date.now()));
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations()) ?? [];
      await Promise.all(regs.map((r) => r.unregister()));
    } catch {
      /* no service worker access: a plain reload still fetches index.html from the network */
    }
    window.location.reload();
  };

  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh: () => update({ updateReady: true }),
    onRegisteredSW: (_url, reg) => {
      registration = reg;
    },
    onRegisterError: (error: unknown) => console.warn("Service worker registration failed", error),
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async promptInstall() {
      if (!deferred) return;
      const event = deferred;
      deferred = null;
      await event.prompt();
      const choice = await event.userChoice;
      update({ install: choice.outcome === "accepted" ? "installed" : "unsupported" });
    },
    dismissInstallHint() {
      writeFlag(window.localStorage, HINT_KEY, "1");
      update({ installHintDismissed: true });
    },
    async applyUpdate() {
      // A successful activation reloads the page before this fires.
      const fallback = setTimeout(() => void reloadFromNetwork(), ACTIVATION_TIMEOUT_MS);
      try {
        if (!registration?.waiting) throw new Error("No waiting service worker");
        // Tells the waiting worker to activate, then reloads once it controls the page.
        await updateSW(true);
      } catch {
        clearTimeout(fallback);
        await reloadFromNetwork();
      }
    },
    reloadFromNetwork,
  };
}
