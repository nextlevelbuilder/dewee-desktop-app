import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { create } from "zustand";
import { LOAD_TIMEOUT_MS, resetScopedStatus } from "./app-status";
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

/**
 * Why a switch did not happen: the server refused or could not be reached, it answered
 * with a different workspace than requested, or it did not answer in time.
 */
export type SwitchFailure = "failed" | "mismatch" | "timeout";

/** Server call that makes `id` the active workspace and returns it as the server sees it. */
export type WorkspaceSwitcher = (id: string) => Promise<SessionWorkspace>;

export interface SessionState {
  /**
   * The Dewee server this session belongs to, as the session layer reports it; null until
   * then. There is no verified server identity contract yet, so local caches keyed by it
   * (dock pins) stay off until a session layer sets it.
   */
  server: string | null;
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
  /** Last switch that did not happen, and why; shown until dismissed. */
  switchFailed: { target: SessionWorkspace; reason: SwitchFailure } | null;
  switcher: WorkspaceSwitcher | null;
  setSession(user: SessionUser | null, workspace: SessionWorkspace | null): void;
  /** Called by the session layer once the server lists workspaces and offers switching. */
  setWorkspaces(workspaces: SessionWorkspace[], switcher: WorkspaceSwitcher): void;
  setInboxCount(n: number): void;
  setServer(server: string | null): void;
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
  // The server connection outlives a sign-out, so it is not part of the signed-out state.
  server: null,
  setServer: (server) => set({ server }),
  setSession: (user, workspace) =>
    set((s) => ({
      user,
      workspace,
      workspaces: s.workspacesListed ? s.workspaces : workspace ? [workspace] : [],
    })),
  setWorkspaces: (workspaces, switcher) => set({ workspaces, workspacesListed: true, switcher }),
  setInboxCount: (inboxCount) => set({ inboxCount }),
}));

export type SwitchResult = "switched" | "unchanged" | "failed" | "discarded";

/**
 * Bumped by every switch and by sign-out. A switch only applies its result while it is
 * still the latest generation, so an answer that arrives after sign-out changes nothing.
 */
let generation = 0;

/** Resolves with the switcher's answer, or with why there is none; never rejects. */
function settle(call: () => Promise<SessionWorkspace>, timeoutMs: number): Promise<SessionWorkspace | "failed" | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    // The executor calls the switcher right away; a synchronous throw becomes a failure.
    new Promise<SessionWorkspace>((answer) => answer(call()))
      .then(
        (ws) => resolve(ws),
        () => resolve("failed"),
      )
      .finally(() => clearTimeout(timer));
  });
}

/**
 * Switch workspace. Workspace-scoped data (query cache, dock, counts, status banners) is
 * cleared before the server call, and the shell renders a skeleton until the new
 * workspace is known, so the previous workspace's content is never shown while switching.
 *
 * Only the requested workspace is accepted: a different answer, an error or no answer
 * within `timeoutMs` returns the user to the current workspace with its count and dock
 * restored and a banner saying why. A result that arrives after sign-out is discarded.
 */
export async function switchWorkspace(
  target: SessionWorkspace,
  clearScopedData: () => void,
  timeoutMs: number = LOAD_TIMEOUT_MS,
): Promise<SwitchResult> {
  const before = useSession.getState();
  if (before.switchingTo || before.workspace?.id === target.id) return "unchanged";
  const switcher = before.switcher;
  if (!switcher) return "failed";
  const mine = ++generation;
  const { apps, activeId, installed } = useDock.getState();
  useSession.setState({ switchingTo: target, switchFailed: null, inboxCount: 0 });
  clearScopedData();
  resetScopedStatus();
  const answer = await settle(() => switcher(target.id), timeoutMs);
  if (mine !== generation) return "discarded";
  if (typeof answer !== "string" && answer.id === target.id) {
    useSession.setState({ workspace: answer, switchingTo: null });
    return "switched";
  }
  // Restore the dock while the skeleton is still up, so saved pins are never overwritten.
  useDock.setState({ apps, activeId, installed });
  useSession.setState({
    switchingTo: null,
    inboxCount: before.inboxCount,
    switchFailed: { target, reason: typeof answer === "string" ? answer : "mismatch" },
  });
  return "failed";
}

/**
 * Sign out of this client. Placeholder until the session API exists: it clears the
 * local session and every workspace-scoped cache, and invalidates any switch in flight.
 * Credentials never live in UI code, so there is nothing else to revoke from here.
 */
export function signOut(clearScopedData: () => void): void {
  generation++;
  useSession.setState(signedOutState);
  clearScopedData();
  resetScopedStatus();
}

/** Clears everything scoped to the current workspace: server data cache, pinned and installed mini-apps. */
export function useClearWorkspaceData(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.cancelQueries();
    queryClient.clear();
    useDock.getState().setApps([]);
    useDock.getState().setActive(null);
    useDock.getState().setInstalled(null);
  }, [queryClient]);
}
