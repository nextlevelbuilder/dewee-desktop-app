import { useEffect } from "react";
import { type DockApp, useDock } from "./mini-app-dock";
import { type SessionState, useSession } from "./session";

/** Minimal storage surface; the browser's localStorage in both hosts. */
export interface PinStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const MAX_PINS = 24;
const MAX_ID = 80;

/**
 * Storage key for one server, principal and workspace, or null while any of them is
 * unknown (then nothing is restored or saved). Version 2 stores ids only; version 1
 * entries, which also held names and trust, are never read.
 */
export function pinKey(s: Pick<SessionState, "server" | "user" | "workspace">): string | null {
  if (!s.server || !s.user || !s.workspace) return null;
  return ["dewee.dock.v2", s.server, s.user.id, s.workspace.id].map(encodeURIComponent).join("|");
}

function defaultStorage(): PinStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID;

/** Saved pin order (app ids) under `key`, or null when nothing usable was saved. */
export function loadDockPins(key: string, storage: PinStorage | null = defaultStorage()): string[] | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return null;
    return [...new Set(list.filter(isId))].slice(0, MAX_PINS);
  } catch {
    return null;
  }
}

export function saveDockPins(key: string, ids: readonly string[], storage: PinStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(key, JSON.stringify(ids.slice(0, MAX_PINS)));
  } catch {
    /* storage full or unavailable: pins last for this session only */
  }
}

/**
 * Saved pins as dock entries. Name, icon and trust always come from the installed
 * catalog, never from storage; ids it no longer lists (uninstalled or revoked) are dropped.
 */
export function resolvePins(ids: readonly string[], installed: readonly DockApp[]): DockApp[] {
  return ids.map((id) => installed.find((a) => a.id === id)).filter((a): a is DockApp => a !== undefined);
}

/**
 * Keep the dock's pin order as a local UI preference per server, principal and
 * workspace. Pins are restored once the installed catalog is known (a failed switch
 * returning to the workspace restores them too) and every change is saved while that
 * scope stays open. Nothing is read or written while the catalog is unknown, while
 * switching or signing out (which empty the dock), or while the scope is incomplete.
 */
export function useDockPersistence(): void {
  const key = useSession(pinKey);
  const switching = useSession((s) => s.switchingTo !== null);
  const installed = useDock((s) => s.installed);
  useEffect(() => {
    if (!key || switching || !installed) return;
    const saved = loadDockPins(key);
    if (saved) useDock.getState().setApps(resolvePins(saved, installed));
    return useDock.subscribe((state, prev) => {
      if (state.apps === prev.apps || !state.installed) return;
      const session = useSession.getState();
      if (session.switchingTo || pinKey(session) !== key) return;
      saveDockPins(
        key,
        state.apps.map((a) => a.id),
      );
    });
  }, [key, switching, installed]);
}
