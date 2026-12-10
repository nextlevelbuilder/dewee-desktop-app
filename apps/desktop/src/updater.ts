import { parseUpdateView, type UpdaterHost, type UpdateView } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/** The event the host sends on every update change (`updater::EVENT`). */
export const UPDATE_EVENT = "dewee://update";

/** `update_install`'s refusal while unsent work would be lost (`updater::UNSENT_WORK`). */
const UNSENT_WORK = "unsent-work";

/**
 * In-app updates as the native host runs them: it checks after launch and on request,
 * downloads and verifies in the background, and installs only on Restart to update.
 */
export async function createUpdaterHost(bridge: Pick<HostBridge, "invoke" | "listen">): Promise<UpdaterHost> {
  const listeners = new Set<() => void>();
  let current: UpdateView = { currentVersion: "0.0.0", phase: "idle" };
  const take = (raw: unknown) => {
    const next = parseUpdateView(raw);
    if (!next || JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("An update listener failed", error);
      }
    }
  };
  await bridge.listen<unknown>(UPDATE_EVENT, take);
  take(await bridge.invoke<unknown>("update_view"));
  return {
    view: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check() {
      bridge.invoke("update_check").catch((error: unknown) => console.warn("Dewee could not check for updates", error));
    },
    async install() {
      try {
        await bridge.invoke("update_install");
        return "restarting";
      } catch (error) {
        if (error === UNSENT_WORK) return "unsent-work";
        throw error;
      }
    },
  };
}
