import type { HostBridge } from "./desktop-session";

/** Event the native host sends for an app menu action the WebView carries out (`lib.rs`). */
export const MENU_EVENT = "dewee://menu";

/**
 * The screen each menu action opens. The host sends only an action name, and only these
 * are followed, so nothing from outside the app picks a route.
 */
const SCREENS: Readonly<Record<string, string>> = { settings: "/settings" };

/**
 * Follows the app menu's actions: Settings… (Cmd+,) opens the Settings screen through the
 * router, so a conversation with unsent work asks first, as any other navigation does.
 * Resolves to a function that stops following.
 */
export function followAppMenu(listen: HostBridge["listen"], navigate: (path: string) => void): Promise<() => void> {
  return listen<unknown>(MENU_EVENT, (action) => {
    const screen = typeof action === "string" && Object.hasOwn(SCREENS, action) ? SCREENS[action] : undefined;
    if (screen) navigate(screen);
  });
}
