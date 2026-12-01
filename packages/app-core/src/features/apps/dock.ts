import type { DockApp } from "../../shell/mini-app-dock";
import type { CatalogEntry } from "./types";

export const detailHref = (id: string) => `/apps/${id}`;

/**
 * The dock entry for a catalog app, if pinned: same id, or a link to that app's own pages.
 * Display names are never used, because two publishers may ship apps with the same name.
 */
export function findDockApp(apps: readonly DockApp[], entry: CatalogEntry): DockApp | undefined {
  const href = detailHref(entry.id);
  return apps.find((a) => a.id === entry.id) ?? apps.find((a) => a.href === href || a.href.startsWith(`${href}/`));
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
