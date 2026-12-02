import { useEffect } from "react";

/**
 * Puts `name` in front of the app's document title while the calling view is mounted, for
 * example "# ops-đơn-hàng · Dewee Chat", so the full name of what is open shows in the tab,
 * the window switcher and history. The app's own title (whatever the host page set) is kept
 * as the suffix and restored when the view closes or the name goes away. An empty name, such
 * as a conversation whose label has not loaded yet, leaves the title alone.
 */
export function useDocumentTitle(name: string | undefined): void {
  useEffect(() => {
    const label = name?.trim();
    if (!label) return;
    const base = document.title;
    document.title = base ? `${label} · ${base}` : label;
    return () => {
      document.title = base;
    };
  }, [name]);
}
