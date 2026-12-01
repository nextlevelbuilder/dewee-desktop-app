import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { create } from "zustand";
import { useDock } from "./mini-app-dock";

export interface SessionUser {
  id: string;
  name: string;
  email?: string;
}

export interface SessionWorkspace {
  id: string;
  name: string;
  region?: string;
}

/** Server call that makes `id` the active workspace and returns it as the server sees it. */
export type WorkspaceSwitcher = (id: string) => Promise<SessionWorkspace>;

export interface SessionState {
  user: SessionUser | null;
  workspace: SessionWorkspace | null;
  inboxCount: number;
  /**
   * Workspaces this user may open. Until the server lists them, this holds only the
   * current workspace and `workspacesListed` stays false.
   */
  workspaces: SessionWorkspace[];
  workspacesListed: boolean;
  /** Target of an in-flight switch; the shell shows no workspace content meanwhile. */
  switchingTo: SessionWorkspace | null;
  /** Last switch target the server refused or that failed; shown until dismissed. */
  switchFailed: SessionWorkspace | null;
  switcher: WorkspaceSwitcher | null;
  setSession(user: SessionUser | null, workspace: SessionWorkspace | null): void;
  /** Called by the session layer once the server lists workspaces and offers switching. */
  setWorkspaces(workspaces: SessionWorkspace[], switcher: WorkspaceSwitcher): void;
  setInboxCount(n: number): void;
}

const signedOutState = {
  user: null,
  workspace: null,
  inboxCount: 0,
  workspaces: [],
  workspacesListed: false,
  switchingTo: null,
  switchFailed: null,
  switcher: null,
} satisfies Partial<SessionState>;

/**
 * Current signed-in identity as reported by the server. Display only: it grants
 * nothing, and is cleared on sign-out or workspace switch before new data loads.
 */
export const useSession = create<SessionState>((set) => ({
  ...signedOutState,
  setSession: (user, workspace) =>
    set((s) => ({
      user,
      workspace,
      workspaces: s.workspacesListed ? s.workspaces : workspace ? [workspace] : [],
    })),
  setWorkspaces: (workspaces, switcher) => set({ workspaces, workspacesListed: true, switcher }),
  setInboxCount: (inboxCount) => set({ inboxCount }),
}));

export type SwitchResult = "switched" | "unchanged" | "failed";

/**
 * Switch workspace. Workspace-scoped data (query cache, dock, counts) is cleared before
 * the server call, and the shell renders a skeleton until the new workspace is known,
 * so the previous workspace's content is never shown while switching. On failure the
 * user stays in the current workspace, whose data is refetched.
 */
export async function switchWorkspace(target: SessionWorkspace, clearScopedData: () => void): Promise<SwitchResult> {
  const { workspace, switcher, switchingTo } = useSession.getState();
  if (switchingTo || workspace?.id === target.id) return "unchanged";
  if (!switcher) return "failed";
  useSession.setState({ switchingTo: target, switchFailed: null, inboxCount: 0 });
  clearScopedData();
  try {
    const next = await switcher(target.id);
    useSession.setState({ workspace: next, switchingTo: null });
    return "switched";
  } catch {
    useSession.setState({ switchingTo: null, switchFailed: target });
    return "failed";
  }
}

/**
 * Sign out of this client. Placeholder until the session API exists: it clears the
 * local session and every workspace-scoped cache. Credentials never live in UI code,
 * so there is nothing else to revoke from here.
 */
export function signOut(clearScopedData: () => void): void {
  useSession.setState(signedOutState);
  clearScopedData();
}

/** Clears everything scoped to the current workspace: server data cache and installed mini-apps. */
export function useClearWorkspaceData(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.cancelQueries();
    queryClient.clear();
    useDock.getState().setApps([]);
    useDock.getState().setActive(null);
  }, [queryClient]);
}
