import type { DeepLink, DeepLinkHost } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/** Event the native host sends when a `dewee://` link is waiting (`deep_link.rs`). */
export const DEEP_LINK_EVENT = "dewee://deep-link";

/**
 * The `dewee://` links the host accepted. The host reads and validates them; this only hands the
 * conversation each names to the app, once.
 */
export function createDesktopDeepLinks(bridge: Pick<HostBridge, "invoke" | "listen">): DeepLinkHost {
  return {
    take: () => bridge.invoke<DeepLink | null>("deep_link_take"),
    subscribe(listener) {
      let stop: (() => void) | null = null;
      let stopped = false;
      bridge
        .listen(DEEP_LINK_EVENT, () => listener())
        .then((unlisten) => {
          if (stopped) unlisten();
          else {
            stop = unlisten;
            // One that arrived before the app was listening.
            listener();
          }
        })
        .catch((error: unknown) => console.warn("Dewee could not follow links", error));
      return () => {
        stopped = true;
        stop?.();
      };
    },
  };
}
