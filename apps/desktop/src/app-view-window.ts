import { type AppViewNotice, type AppViewWindowHost, parseAppViewNotice } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/** The event the host sends every view-window notice on (`app_view_window::EVENT`). */
export const APP_VIEW_EVENT = "dewee://app-view";

/**
 * The mini-app view window as the native host runs it (`src-tauri/src/app_view_window.rs`):
 * a separate window with its own WebView2 environment behind a deny-all egress proxy,
 * checked before each view. Notices that are not well formed are dropped.
 */
export function createAppViewWindowHost(bridge: HostBridge): AppViewWindowHost {
  return {
    open: async (title) => {
      const generation = await bridge.invoke<unknown>("app_view_open", { title });
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
        throw new Error("the host answered without a view");
      }
      return generation;
    },
    post: (generation, message) => bridge.invoke<void>("app_view_post", { generation, message }),
    focus: (generation) => bridge.invoke<void>("app_view_focus", { generation }),
    close: (generation) => bridge.invoke<void>("app_view_close", { generation }),
    listen: (handler: (notice: AppViewNotice) => void) =>
      bridge.listen<unknown>(APP_VIEW_EVENT, (payload) => {
        const notice = parseAppViewNotice(payload);
        if (notice) handler(notice);
      }),
  };
}
