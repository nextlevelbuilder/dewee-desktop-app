import { createContext, type ReactNode, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { SessionWorkspace } from "../../shell/session";
import { useSignInSession } from "./sign-in-adapter";
import { createWorkspaceWatcher, type WatchView, type WorkspaceWatcher } from "./workspace-watcher";

const WatcherContext = createContext<WorkspaceWatcher | null>(null);

/**
 * Follows the signed-in account's workspace list for the screens below. One watcher per account:
 * a sign-out or another account ends it with everything it knew. It outlives a workspace change,
 * so it can still say which workspace it opened.
 */
export function WorkspaceWatchProvider({ children }: { children?: ReactNode }) {
  const { session, adapter } = useSignInSession();
  const accountId = session.status === "signed-in" ? session.account.id : null;
  const workspaceId = session.status === "signed-in" ? (session.account.workspace?.id ?? null) : null;
  const watcher = useMemo(() => {
    const source = adapter?.workspaceList;
    if (!adapter || !source || accountId === null) return null;
    return createWorkspaceWatcher(source, () => {
      const now = adapter.getSession();
      return now.status === "signed-in" ? (now.account.workspace ?? null) : null;
    });
  }, [adapter, accountId]);
  useEffect(() => watcher?.start(), [watcher]);
  // Opened by any route (the offer, the workspace menu): it needs no offer any more.
  useEffect(() => {
    if (workspaceId !== null) watcher?.dismiss(workspaceId);
  }, [watcher, workspaceId]);
  return <WatcherContext.Provider value={watcher}>{children}</WatcherContext.Provider>;
}

const NOTHING: WatchView = { listing: null, checking: false, result: null, over: false, ready: [], opened: null };
const noSubscription = () => () => {};
const nothing = () => NOTHING;

export interface WorkspaceWatch extends WatchView {
  check(): void;
  dismiss(workspace: SessionWorkspace): void;
}

/** The workspace list as the app knows it; everything is empty for a host that lists none. */
export function useWorkspaceWatch(): WorkspaceWatch {
  const watcher = useContext(WatcherContext);
  const view = useSyncExternalStore(watcher?.subscribe ?? noSubscription, watcher?.view ?? nothing, watcher?.view ?? nothing);
  return { ...view, check: () => void watcher?.check(), dismiss: (workspace) => watcher?.dismiss(workspace.id) };
}
