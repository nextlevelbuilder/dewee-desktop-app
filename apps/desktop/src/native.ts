import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { HostBridge } from "./desktop-session";

/** Opens an http(s) URL in the user's default browser through the native host. */
export function openUrl(url: string): Promise<void> {
  return invoke("open_external", { url });
}

/**
 * Whether invoke bodies reach the host as raw bytes (Tauri's custom-protocol IPC). Where the
 * WebView falls back to postMessage, a body is serialized to JSON first, a number per byte,
 * before the host can refuse it; so the host is asked first, with an empty body, and a file
 * is never sent where raw bodies do not arrive. Only a yes is kept for the page: a no may
 * have a passing cause, so the next file asks again.
 */
let rawBodies: Promise<boolean> | null = null;
function rawBodiesReachHost(command: string): Promise<boolean> {
  if (rawBodies) return rawBodies;
  const asked = invoke(command, new Uint8Array(0), { headers: { "x-dewee-upload": "probe" } }).then(
    () => true,
    () => {
      if (rawBodies === asked) rawBodies = null;
      return false;
    },
  );
  rawBodies = asked;
  return asked;
}

/** The native host's typed commands and events, for the desktop session. */
export const hostBridge: HostBridge = {
  invoke<T>(command: string, args?: Record<string, unknown>) {
    return invoke<T>(command, args);
  },
  listen<T>(event: string, handler: (payload: T) => void) {
    return listen<T>(event, (e) => handler(e.payload));
  },
  channel<T>(onMessage: (value: T) => void) {
    const channel = new Channel<T>();
    channel.onmessage = onMessage;
    return channel;
  },
  async invokeBytes<T>(command: string, body: Uint8Array, meta: Record<string, string>, onProgress: (value: unknown) => void) {
    if (!(await rawBodiesReachHost(command))) {
      // The host's own error shape, so the session explains it like any other refusal.
      throw { code: "NOT_IMPLEMENTED", message: "This system's WebView cannot hand files to Dewee directly." };
    }
    const channel = new Channel<unknown>();
    channel.onmessage = onProgress;
    // A raw body leaves no JSON arguments, so the metadata and the progress channel travel
    // in one form-encoded header the command parses.
    const header = new URLSearchParams({ ...meta, progress: channel.toJSON() }).toString();
    return invoke<T>(command, body, { headers: { "x-dewee-upload": header } });
  },
};
