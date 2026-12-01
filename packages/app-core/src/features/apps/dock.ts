import type { DockApp } from "../../shell/mini-app-dock";
import type { CatalogEntry } from "./types";

export const detailHref = (id: string) => `/apps/${id}`;

/**
 * The dock entry for a catalog app, if pinned. Dock entries may predate catalog ids, so a
 * link to the app page or the same display name in this workspace also counts as a match.
 */
export function findDockApp(apps: readonly DockApp[], entry: CatalogEntry): DockApp | undefined {
  return (
    apps.find((a) => a.id === entry.id) ??
    apps.find((a) => a.href === detailHref(entry.id) || a.href.startsWith(`${detailHref(entry.id)}/`)) ??
    apps.find((a) => a.name === entry.name)
  );
}

/** MCP Apps are managed per connector, so only official and community apps can be pinned. */
export function canPin(entry: CatalogEntry): boolean {
  return entry.installed && entry.trust !== "mcp";
}

export function toDockApp(entry: CatalogEntry): DockApp {
  return {
    id: entry.id,
    name: entry.name,
    mono: entry.mono,
    color: entry.color,
    iconUrl: entry.iconUrl,
    trust: entry.trust === "community" ? "community" : "official",
    href: detailHref(entry.id),
  };
}

export function pinApp(apps: readonly DockApp[], entry: CatalogEntry): DockApp[] {
  if (!canPin(entry) || findDockApp(apps, entry)) return [...apps];
  return [...apps, toDockApp(entry)];
}

export function unpinApp(apps: readonly DockApp[], entry: CatalogEntry): DockApp[] {
  const match = findDockApp(apps, entry);
  return match ? apps.filter((a) => a !== match) : [...apps];
}
