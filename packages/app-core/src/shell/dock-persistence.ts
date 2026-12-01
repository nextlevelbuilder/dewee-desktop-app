import { useEffect } from "react";
import { type DockApp, useDock } from "./mini-app-dock";
import { useSession } from "./session";

/** Minimal storage surface; the browser's localStorage in both hosts. */
export interface PinStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const key = (workspaceId: string) => `dewee.dock.v1.${workspaceId}`;
const MAX_PINS = 24;

function defaultStorage(): PinStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** Stored pins are local data: accept only well-formed entries with in-app links and local icons. */
function parsePin(v: unknown): DockApp | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Record<string, unknown>;
  if (!isText(a.id, 80) || !isText(a.name, 80) || !isText(a.mono, 8) || !isText(a.href, 200)) return null;
  if (!a.href.startsWith("/") || a.href.startsWith("//")) return null;
  if (a.trust !== "official" && a.trust !== "community") return null;
  const pin: DockApp = { id: a.id, name: a.name, mono: a.mono, href: a.href, trust: a.trust };
  if (isText(a.color, 64) && /^[\w\s().%#,/-]+$/.test(a.color)) pin.color = a.color;
  if (isText(a.iconUrl, 500) && (a.iconUrl.startsWith("/") || a.iconUrl.startsWith("data:image/"))) pin.iconUrl = a.iconUrl;
  return pin;
}

/** Pinned mini-apps saved for a workspace, or null when nothing was saved (or it is unreadable). */
export function loadDockPins(workspaceId: string, storage: PinStorage | null = defaultStorage()): DockApp[] | null {
  try {
    const raw = storage?.getItem(key(workspaceId));
    if (!raw) return null;
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return null;
    return list
      .slice(0, MAX_PINS)
      .map(parsePin)
      .filter((p): p is DockApp => p !== null);
  } catch {
    return null;
  }
}

export function saveDockPins(workspaceId: string, apps: readonly DockApp[], storage: PinStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(key(workspaceId), JSON.stringify(apps.slice(0, MAX_PINS)));
  } catch {
    /* storage full or unavailable: pins last for this session only */
  }
}

/**
 * Keep dock pins per workspace as a local UI preference: restore them when a workspace
 * opens (or a failed switch returns to it) and save every change while it stays open.
 * Changes made while switching or signing out (which empty the dock) are never written
 * to any workspace.
 */
export function useDockPersistence(workspaceId: string | null): void {
  const switching = useSession((s) => s.switchingTo !== null);
  useEffect(() => {
    if (!workspaceId || switching) return;
    const saved = loadDockPins(workspaceId);
    if (saved) useDock.getState().setApps(saved);
    return useDock.subscribe((state, prev) => {
      if (state.apps === prev.apps) return;
      const session = useSession.getState();
      if (session.switchingTo || session.workspace?.id !== workspaceId) return;
      saveDockPins(workspaceId, state.apps);
    });
  }, [workspaceId, switching]);
}
