import { create } from "zustand";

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

export interface SessionState {
  user: SessionUser | null;
  workspace: SessionWorkspace | null;
  inboxCount: number;
  setSession(user: SessionUser | null, workspace: SessionWorkspace | null): void;
  setInboxCount(n: number): void;
}

/**
 * Current signed-in identity as reported by the server. Display only: it grants
 * nothing, and is cleared on sign-out or workspace switch before new data loads.
 */
export const useSession = create<SessionState>((set) => ({
  user: null,
  workspace: null,
  inboxCount: 0,
  setSession: (user, workspace) => set({ user, workspace }),
  setInboxCount: (inboxCount) => set({ inboxCount }),
}));
