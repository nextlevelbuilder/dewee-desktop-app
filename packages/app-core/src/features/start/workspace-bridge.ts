/**
 * Connects a host's sign-in adapter (the web's BFF, the desktop's native session) to the shell's workspace menu (`useSession`):
 * - publishes the workspaces the member can open, with the adapter's `switchWorkspace`
 *   as the menu's switcher, and publishes again whenever the shell resets them;
 * - settles the shell's unconfirmed-workspace hold. After a switch that failed or timed
 *   out, side effects stay held until the adapter has read the list again and reported
 *   the active workspace (`confirmActiveWorkspace`); a failed read is retried with backoff.
 */
import { confirmActiveWorkspace, type SessionWorkspace, useSession, type WorkspaceSwitcher } from "../../shell/session";
import type { SignInAdapter } from "./sign-in-adapter";

/** Waits between attempts to confirm the active workspace; the last one repeats. */
export const CONFIRM_RETRY_MS = [2_000, 5_000, 15_000, 30_000] as const;

/** What the workspace menu needs from a host that lets a person choose between workspaces. */
export interface WorkspaceSource extends Pick<SignInAdapter, "getSession" | "subscribe"> {
  /** The workspaces that can be opened now, as last listed. */
  listWorkspaces(): readonly SessionWorkspace[];
  onWorkspacesChanged(listener: () => void): () => void;
  readonly switchWorkspace: WorkspaceSwitcher;
  /** Which workspace is active after a switch without a definite answer; null when none is. */
  confirmWorkspace(): Promise<SessionWorkspace | null>;
}

export interface BridgeOptions {
  session?: typeof useSession;
  confirm?: (active: SessionWorkspace) => void;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const same = (a: readonly SessionWorkspace[], b: readonly SessionWorkspace[]) =>
  a.length === b.length && a.every((w, i) => w.id === b[i]?.id && w.name === b[i]?.name);

/** Starts the bridge; the returned function stops it. */
export function connectWorkspaces(adapter: WorkspaceSource, opts: BridgeOptions = {}): () => void {
  const store = opts.session ?? useSession;
  const confirm = opts.confirm ?? ((active: SessionWorkspace) => confirmActiveWorkspace(active));
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });
  let confirming = false;
  let waiting = false;
  let attempt = 0;
  let stopRetry: () => void = () => {};
  let stopped = false;

  const publish = () => {
    if (adapter.getSession().status !== "signed-in") return;
    const list = adapter.listWorkspaces();
    const s = store.getState();
    if (!list.length) return;
    if (s.workspacesListed && s.switcher === adapter.switchWorkspace && same(s.workspaces, list)) return;
    s.setWorkspaces([...list], adapter.switchWorkspace);
  };

  const settle = () => {
    const s = store.getState();
    if (!s.workspaceUnconfirmed) {
      attempt = 0;
      waiting = false;
      stopRetry();
      return;
    }
    // A switch in flight answers for itself; a retry already waiting runs on its own.
    if (s.switchingTo || confirming || waiting) return;
    confirming = true;
    adapter
      .confirmWorkspace()
      .then((active) => {
        // A switch begun meanwhile answers for itself; confirming now would discard its answer.
        if (stopped || store.getState().switchingTo) return;
        if (active && store.getState().workspaceUnconfirmed) confirm(active);
        if (store.getState().workspaceUnconfirmed) throw new Error("Workspace still unconfirmed");
        attempt = 0;
      })
      .catch(() => {
        if (stopped) return;
        const wait = CONFIRM_RETRY_MS[Math.min(attempt, CONFIRM_RETRY_MS.length - 1)] ?? 30_000;
        attempt += 1;
        waiting = true;
        stopRetry = setTimer(() => {
          waiting = false;
          settle();
        }, wait);
      })
      .finally(() => {
        confirming = false;
        // That switch may have ended by now, and left the workspace unknown again.
        if (!stopped) settle();
      });
  };

  const unsubscribeStore = store.subscribe(() => {
    publish();
    settle();
  });
  const unsubscribeSession = adapter.subscribe(publish);
  const unsubscribeList = adapter.onWorkspacesChanged(publish);
  publish();
  settle();
  return () => {
    stopped = true;
    stopRetry();
    unsubscribeStore();
    unsubscribeSession();
    unsubscribeList();
  };
}
