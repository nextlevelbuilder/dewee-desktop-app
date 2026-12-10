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
/** How long a waiting worker has to say what it precaches; no answer reads as "not this version". */
const ASK_TIMEOUT_MS = 3_000;

/** Storage is read through a getter: the getter itself throws when the browser blocks storage. */
type StorageGetter = () => Storage | undefined;
const local: StorageGetter = () => window.localStorage;
const session: StorageGetter = () => window.sessionStorage;

function readFlag(storage: StorageGetter, key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeFlag(storage: StorageGetter, key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    /* storage blocked or unavailable (private mode): the flag lasts for this page only */
  }
}

/** This page's own entry script as the service worker's precache lists it (`assets/…`), or null. */
function entryScript(): string | null {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src");
  return src?.startsWith("/assets/") ? src.slice(1) : null;
}

/** The registration's waiting worker now, or null (none, or no service worker access). */
async function waitingWorker(): Promise<ServiceWorker | null> {
  try {
    return (await navigator.serviceWorker?.getRegistration())?.waiting ?? null;
  } catch {
    return null;
  }
}

/**
 * Asks `worker` whether it precaches `entry` (`sw.ts` answers PRECACHES on the port sent with
 * the message). The question goes to that worker alone: nothing reaches the active worker,
 * whose restart just after another tab's SKIP_WAITING would hold the update's activation.
 */
function precaches(worker: ServiceWorker, entry: string): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (listed: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(listed);
    };
    const timer = setTimeout(() => done(false), ASK_TIMEOUT_MS);
    channel.port1.onmessage = (event) => done(event.data === true);
    try {
      worker.postMessage({ type: "PRECACHES", url: `/${entry}` }, [channel.port2]);
    } catch {
      done(false);
    }
  });
}

/**
 * True when the waiting worker brings the version this page already runs, because page
 * loads reach the network (`pwa-navigation.ts`): the waiting worker precaches this page's
 * own entry script. Only a worker that installed after this page loaded is asked; one
 * already waiting at load (an update postponed with Later) is older than this page. Any
 * doubt (an older waiting worker, no answer, an error) reads as false, so the user is asked.
 */
async function runsWaitingVersion(entry: string, waitingAtLoad: Promise<ServiceWorker | null>): Promise<boolean> {
  const [before, now] = await Promise.all([waitingAtLoad, waitingWorker()]);
  if (now === null || now === before) return false;
  return precaches(now, entry);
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
 * the next navigation after Later). Only that tab reloads; other open tabs are told the
 * update happened elsewhere and reload when the user is ready, never over unsent text.
 * If activation fails or the new worker does not take control in time, the app
 * unregisters the worker and reloads the current network version; a session flag stops
 * this from looping. Retry and failed pages use a plain reload that keeps the offline
 * app shell. Only the public app shell is cached.
 *
 * Page loads reach the network, so a reload while online already runs the new version
 * under the old worker. Such a page is not asked to update: the waiting worker is activated
 * at once, without a reload, so the offline shell matches the version it runs. Other tabs
 * still on the old version are told as when an update is accepted elsewhere. A worker that
 * was already waiting when the page loaded is never activated this way: it may be older.
 *
 * The plugin adds one takeover listener per prompt and never removes them, so one takeover
 * can call `onNeedReload` several times; only the first call for a new controller counts.
 */
export function createWebPwaHost(): PwaHost {
  const listeners = new Set<() => void>();
  let deferred: BeforeInstallPromptEvent | null = null;
  // Read before the service worker registers, so a worker installed by this page is not counted.
  const waitingAtLoad = waitingWorker();
  let registration: ServiceWorkerRegistration | undefined;
  let snapshot: PwaSnapshot = {
    install: isStandalone() ? "installed" : isIos() ? "ios-manual" : "unsupported",
    installHintDismissed: readFlag(local, HINT_KEY) === "1",
    updateReady: false,
    reloadRequired: false,
  };
  /** Set when the user chose Reload now in this tab. */
  let accepted = false;
  /** Set while the worker for the version this page already runs takes control; that takeover clears it. */
  let current = false;
  /** The controller whose takeover was last handled. */
  let handledController: ServiceWorker | null = null;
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
    const last = Number(readFlag(session, ROLLBACK_KEY) ?? 0);
    if (Date.now() - last < ROLLBACK_GUARD_MS) {
      window.location.reload();
      return;
    }
    writeFlag(session, ROLLBACK_KEY, String(Date.now()));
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
    onNeedRefresh: () => {
      current = false;
      const entry = entryScript();
      if (entry === null) {
        update({ updateReady: true });
        return;
      }
      void runsWaitingVersion(entry, waitingAtLoad).then((deployed) => {
        if (!deployed) {
          update({ updateReady: true });
          return;
        }
        current = true;
        updateSW(false).catch(() => {
          current = false;
          update({ updateReady: true });
        });
      });
    },
    // Runs in every open tab once the new version takes control, including tabs that did
    // not ask for it. Only the tab that accepted reloads; the others keep their drafts. A
    // tab that already runs the new version has nothing to reload.
    onNeedReload: () => {
      const controller = navigator.serviceWorker?.controller ?? null;
      if (controller !== null) {
        if (controller === handledController) return;
        handledController = controller;
      }
      // The user chose Reload now here: reload, even if the worker taking over is one this page runs.
      if (accepted) {
        window.location.reload();
        return;
      }
      if (current) {
        current = false;
        // An update postponed earlier is replaced by the version this page runs.
        update({ updateReady: false });
        return;
      }
      update({ updateReady: false, reloadRequired: true });
    },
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
      writeFlag(local, HINT_KEY, "1");
      update({ installHintDismissed: true });
    },
    async applyUpdate() {
      // The new version already controls this tab (activated in another one): just reload.
      if (snapshot.reloadRequired) {
        window.location.reload();
        return;
      }
      accepted = true;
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
    reload: () => window.location.reload(),
    reloadFromNetwork,
  };
}
