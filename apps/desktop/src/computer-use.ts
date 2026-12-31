import {
  COMPUTER_USE_OFF,
  type ComputerUseHost,
  type ComputerUseView,
  parseComputerUsePermissions,
  parseComputerUseView,
} from "@dewee/app-core";
import type { Locale, ServerCapabilities } from "@dewee/core";
import type { HostBridge } from "./desktop-session";
import { requestRestart } from "./window-close";

/** The event the host sends on every Computer Use change (`computer_use::EVENT`). */
export const COMPUTER_USE_EVENT = "dewee://computer-use";

/**
 * Computer Use as the native host runs it. The host decides when the broker runs (its own
 * capability read, the opt-in, the signed-in session) and shows the consent prompt itself;
 * this only shows its state and passes on the person's opt-ins, stop, ending one grant, pause,
 * resume and keep awake.
 */
export async function createComputerUseHost(bridge: Pick<HostBridge, "invoke" | "listen">): Promise<ComputerUseHost> {
  const listeners = new Set<() => void>();
  let current: ComputerUseView = COMPUTER_USE_OFF;
  const take = (raw: unknown) => {
    const next = parseComputerUseView(raw);
    if (!next || JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("A Computer Use listener failed", error);
      }
    }
  };
  await bridge.listen<unknown>(COMPUTER_USE_EVENT, take);
  take(await bridge.invoke<unknown>("computer_use_view"));
  const send = (command: string, args?: Record<string, unknown>) => {
    bridge.invoke(command, args).catch((error: unknown) => console.warn(`Dewee could not ${command}`, error));
  };
  return {
    view: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async setOptIn(on) {
      await bridge.invoke("computer_use_set_opt_in", { on });
    },
    async setVirtualScreen(on) {
      await bridge.invoke("computer_use_set_virtual_screen", { on });
    },
    stop: () => send("computer_use_stop"),
    stopGrant: (grantId) => send("computer_use_stop_grant", { grantId }),
    pause: () => send("computer_use_pause"),
    resume: () => send("computer_use_resume"),
    retry: () => send("computer_use_retry"),
    dismissGrantFailed: () => send("computer_use_dismiss_grant_failed"),
    keepAwake: (minutes) => send("computer_use_keep_awake", { minutes }),
    async permissions() {
      return parseComputerUsePermissions(await bridge.invoke<unknown>("computer_use_permissions"));
    },
    async requestPermission(permission) {
      await bridge.invoke("computer_use_request_permission", { permission });
    },
    restartApp: () => requestRestart((command) => bridge.invoke(command), "computer_use_restart_app"),
  };
}

/**
 * Tells the host which workspace is open, whatever the capability map says: the host reads
 * that workspace's switch itself, on every change here and periodically, so it can say
 * "your workspace has not turned it on" and stop the broker when the switch turns off. A
 * workspace that cannot be looked up for now (a network failure) changes nothing, so a
 * passing failure never stops the broker. This never starts anything on its own.
 * Returns a function that stops following.
 */
export function followWorkspace(
  bridge: Pick<HostBridge, "invoke">,
  capabilities: Pick<ServerCapabilities, "subscribe">,
  workspace: (signal: AbortSignal) => Promise<string>,
  locale: () => Locale,
): () => void {
  let last: string | null = null;
  let pending: AbortController | null = null;
  const sync = (workspaceId: string | null) => {
    const key = JSON.stringify([workspaceId, locale()]);
    if (key === last) return;
    last = key;
    bridge
      .invoke("computer_use_sync", { workspaceId, locale: locale() })
      .catch((error: unknown) => console.warn("Dewee could not update Computer Use", error));
  };
  const check = () => {
    pending?.abort();
    pending = null;
    const controller = new AbortController();
    pending = controller;
    workspace(controller.signal).then(
      (id) => {
        if (pending === controller) sync(id);
      },
      () => {
        // Keep the workspace the host was last told; signing out is followed by the host.
      },
    );
  };
  const stop = capabilities.subscribe(check);
  check();
  return () => {
    stop();
    pending?.abort();
  };
}
