import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { HostBridge } from "./desktop-session";

/** Opens an http(s) URL in the user's default browser through the native host. */
export function openUrl(url: string): Promise<void> {
  return invoke("open_external", { url });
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
  invokeBytes<T>(command: string, body: Uint8Array, meta: Record<string, string>, onProgress: (value: unknown) => void) {
    const channel = new Channel<unknown>();
    channel.onmessage = onProgress;
    // A raw body leaves no JSON arguments, so the metadata and the progress channel travel
    // in one form-encoded header the command parses.
    const header = new URLSearchParams({ ...meta, progress: channel.toJSON() }).toString();
    return invoke<T>(command, body, { headers: { "x-dewee-upload": header } });
  },
};
