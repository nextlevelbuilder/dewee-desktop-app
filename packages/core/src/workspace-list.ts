/**
 * The person's workspace list (`GET /api/client/v1/workspaces`) as both hosts read it. Each entry
 * carries a `status`: `active` (or `ready`) can be opened now; `not_ready` has not finished its
 * setup, which covers one being provisioned, one that needs a provider and one whose setup failed
 * alike; `suspended` is switched off. A value this app does not know is left out of every list,
 * so an older or newer server never makes the app claim something about that workspace.
 */
import { ClientError } from "./transport";

export interface ListedWorkspace {
  id: string;
  /** As the server names it; empty when it sent no name. */
  name: string;
}

export type WaitingStatus = "not_ready" | "suspended";

export interface WaitingWorkspace extends ListedWorkspace {
  status: WaitingStatus;
}

export interface WorkspaceListing {
  /** Workspaces that can be opened now, in the server's order. */
  open: readonly ListedWorkspace[];
  /** Workspaces to name but never open, select or request data for. */
  waiting: readonly WaitingWorkspace[];
  /** The server answered that this person is in no workspace at all. */
  empty: boolean;
}

const unreadable = () => new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });

/**
 * Reads a success answer. The server names the `id` and `status` of every workspace. An answer
 * without a list, or with an entry that lacks either, does not say which workspaces are open: left
 * out, the workspace in use would count as closed. It throws `unexpected-answer`, as an answer that
 * is not JSON does. A missing name blocks nothing.
 */
export function readWorkspaceListing(raw: unknown): WorkspaceListing {
  const list = typeof raw === "object" && raw !== null ? (raw as { workspaces?: unknown }).workspaces : undefined;
  if (!Array.isArray(list)) throw unreadable();
  const open: ListedWorkspace[] = [];
  const waiting: WaitingWorkspace[] = [];
  for (const entry of list as unknown[]) {
    if (typeof entry !== "object" || entry === null) throw unreadable();
    const { id, name: rawName, status } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof status !== "string") throw unreadable();
    const name = typeof rawName === "string" ? rawName : "";
    if (status === "active" || status === "ready") open.push({ id, name });
    else if (status === "not_ready" || status === "suspended") waiting.push({ id, name, status });
  }
  return { open, waiting, empty: list.length === 0 };
}

/** Whether two listings say the same, so a host keeps the object it already published. */
export function sameWorkspaceListing(a: WorkspaceListing | null, b: WorkspaceListing | null): boolean {
  return a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
}

/**
 * A workspace's page in the console at `origin`: its setup until that is finished. Null without a
 * console, or for an id that would not stay one path segment.
 */
export function consoleWorkspaceUrl(origin: string | null, workspaceId: string): string | null {
  if (!origin || workspaceId === "." || workspaceId === "..") return null;
  return `${origin}/workspaces/${encodeURIComponent(workspaceId)}`;
}

/** The console page that creates a workspace; null without a console. */
export function consoleNewWorkspaceUrl(origin: string | null): string | null {
  return origin && `${origin}/workspaces/setup?create=1`;
}
