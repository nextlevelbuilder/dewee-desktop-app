import { invoke } from "@tauri-apps/api/core";

/** Opens an http(s) URL in the user's default browser through the native host. */
export function openUrl(url: string): Promise<void> {
  return invoke("open_external", { url });
}
