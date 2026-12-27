import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { create } from "zustand";
import { LOAD_TIMEOUT_MS, resetScopedStatus, setSideEffectHold } from "./app-status";
import { stopForSessionEnd } from "./device-control";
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
 * Why a switch did not happen.
 * - `refused`: the server definitely refused it (the switcher threw `WorkspaceSwitchRefused`);
 *   the active workspace is unchanged.
 * - `failed`: any other error. The request may have reached the server, so the active
 *   workspace is unknown.
 * - `mismatch`: the server answered with a different workspace than requested.
 * - `timeout`: no answer in time. A later answer naming the target is still applied.
 * - `incomplete`: it timed out, and the host then said it will never make it
 *   (`WorkspaceSwitchIncomplete`). Told only once the active workspace is confirmed.
 */
export type SwitchFailure = "refused" | "failed" | "mismatch" | "timeout" | "incomplete";

/**
 * PROPOSAL: what a session layer's switcher throws when the server definitely refused the
 * switch (for example, no access to that workspace), so the active workspace is known to
 * be unchanged. Every other error leaves the active workspace unconfirmed. Not a verified
 * Gateway contract.
 */
export class WorkspaceSwitchRefused extends Error {
  constructor(message = "The server refused the workspace switch") {
    super(message);
    this.name = "WorkspaceSwitchRefused";
  }
}

/**
 * What a host's switcher throws for a switch that nobody refused, but that can no longer move the
 * person: it failed before it changed anything, or a later confirmation or choice took its place.
 */
export class WorkspaceSwitchIncomplete extends Error {
  constructor(options?: ErrorOptions) {
    super("The workspace switch was not completed", options);
    this.name = "WorkspaceSwitchIncomplete";
  }
}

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
  /** Last switch that did not happen, and why. `refused` and `incomplete` can be dismissed; the others last until confirmed. */
  switchFailed: { target: SessionWorkspace; reason: SwitchFailure } | null;
  /**
   * The active workspace is unknown: a switch failed, timed out or got a different answer
   * after it may have reached the server. Requests with side effects are held while this
   * is set (see `setSideEffectHold`).
   *
   * Requirement on the session layer, before anything calls `setWorkspaces` in a shipped
   * build: read the server's active workspace and report it with `confirmActiveWorkspace`.
   * Until then the marker stays set, the banner says the workspace is being checked, and
   * side effects stay held. It also clears on a successful switch, a late answer naming the
   * target, and any session end or principal change.
   */
  workspaceUnconfirmed: boolean;
  /** A timed-out switch that finished after all; shown until dismissed. */
  lateSwitch: SessionWorkspace | null;
  /** A sign-out from the account menu is waiting for the sign-in adapter. */
  signingOut: boolean;
  /**
   * The last sign-out from the account menu left this account signed in: the adapter
   * failed, or did not answer within its time limit. Shown with Retry until dismissed.
   */
  signOutFailed: "failed" | "timeout" | null;
  switcher: WorkspaceSwitcher | null;
  /**
   * Show who is signed in. A different principal (or none) after a signed-in one runs the
   * whole session-end routine, `resetSessionState`; any identity change invalidates a switch
   * in flight.
   */
  setSession(user: SessionUser | null, workspace: SessionWorkspace | null): void;
  /** Called by the session layer once the server lists workspaces and offers switching. */
  setWorkspaces(workspaces: SessionWorkspace[], switcher: WorkspaceSwitcher): void;
  setInboxCount(n: number): void;
  setServer(server: string | null): void;
}

const switchState = {
  switchingTo: null,
  switchFailed: null,
  workspaceUnconfirmed: false,
  lateSwitch: null,
} satisfies Partial<SessionState>;

const signedOutState = {
  user: null,
  workspace: null,
  inboxCount: 0,
  workspaces: [],
  workspacesListed: false,
  switcher: null,
  signingOut: false,
  signOutFailed: null,
  ...switchState,
} satisfies Partial<SessionState>;

/**
 * Bumped by every switch, every identity change, confirmation and session end. A switch
 * only applies its result while it is still the latest generation, so an answer that
 * arrives after sign-out, an account change or a confirmation changes nothing.
 */
let generation = 0;

/**
 * Targets of switches that timed out and have no answer yet. A host may announce the new workspace
 * as a session change before the switch itself answers; the person is told about that one too.
 */
const overdue = new Set<{ readonly id: string }>();

/**
 * The person's last choice, while it is a switch that timed out and they have not been told how it
 * ended. `ended` is set once it is certain that it will not happen. Forgotten with the next choice,
 * and when the person or the workspace changes.
 */
let lastTimedOut: TimedOutChoice | null = null;
interface TimedOutChoice {
  readonly target: SessionWorkspace;
  ended: "refused" | "incomplete" | null;
}

/** How the last timed-out choice ended without a move, for the one time it is shown; null when not known. */
function takeLateEnding(): SessionState["switchFailed"] {
  if (!lastTimedOut?.ended) return null;
  const { target, ended } = lastTimedOut;
  lastTimedOut = null;
  return { target, reason: ended };
}

/**
 * Current signed-in identity as reported by the server. Display only: it grants
 * nothing, and is cleared on sign-out or workspace switch before new data loads.
 */
export const useSession = create<SessionState>((set, get) => ({
  ...signedOutState,
  // The server connection outlives a sign-out, so it is not part of the signed-out state.
  server: null,
  setServer: (server) => set({ server }),
  setSession: (user, workspace) => {
    const s = get();
    if (s.user && s.user.id !== user?.id) {
      resetSessionState(user ? { user, workspace } : null);
      return;
    }
    const changed = s.user?.id !== user?.id || s.workspace?.id !== workspace?.id;
    if (changed) {
      generation++;
      lastTimedOut = null;
    }
    set({
      user,
      workspace,
      workspaces: s.workspacesListed ? s.workspaces : workspace ? [workspace] : [],
      ...(changed ? switchState : {}),
    });
  },
  setWorkspaces: (workspaces, switcher) => set({ workspaces, workspacesListed: true, switcher }),
  setInboxCount: (inboxCount) => set({ inboxCount }),
}));

// Requests with side effects wait while the active workspace is unknown.
useSession.subscribe((s, prev) => {
  if (s.workspaceUnconfirmed !== prev.workspaceUnconfirmed) setSideEffectHold(s.workspaceUnconfirmed);
});

/** Pinned, active and installed mini-apps all belong to one workspace of one principal. */
function clearDock(): void {
  useDock.setState({ apps: [], activeId: null, installed: null });
}

let registeredClearer: () => void = () => {};

/** The query-cache part of clearing a workspace, registered by `ScopedDataRegistrar`. */
function clearRegistered(): void {
  registeredClearer();
}

/**
 * The one session-end routine. Every path that ends a session or changes who is signed in
 * or which workspace is open calls it: the shell's sign-out, the sign-in observer (sign-in,
 * account or workspace switch, sign-out, expiry, revocation, another window) and
 * `setSession` with a different principal. It
 * - stops device control when the principal ends or changes, and hides that session's
 *   details (see `stopForSessionEnd`);
 * - invalidates any switch in flight and clears the switch banners and the
 *   unconfirmed-workspace marker, but says so when `next` is where a timed-out switch led;
 * - shows `next` (or nobody), clears the inbox count, then the dock with its installed
 *   catalog (session first, so saved pins are never overwritten);
 * - resets workspace-scoped status (rate limit, degraded areas).
 * The query cache is the caller's: the observer resets it its own way, sign-out clears it.
 *
 * `principalChanged` defaults to a change of user id. A caller that knows more (the
 * observer compares sign-in accounts, which differ across servers even when a user id
 * repeats) passes it.
 */
export function resetSessionState(
  next: { user: SessionUser | null; workspace: SessionWorkspace | null } | null,
  principalChanged: boolean = useSession.getState().user?.id !== next?.user?.id,
): void {
  const s = useSession.getState();
  const nextUser = next?.user ?? null;
  // First, so nothing below can keep an agent running for a principal who left.
  if (s.user && principalChanged) stopForSessionEnd();
  generation++;
  const workspace = nextUser ? (next?.workspace ?? null) : null;
  if (principalChanged || !nextUser) overdue.clear();
  lastTimedOut = null;
  // Not when the person is waiting for this very workspace again.
  const late = workspace && s.switchingTo?.id !== workspace.id && [...overdue].some((w) => w.id === workspace.id);
  useSession.setState({
    ...switchState,
    lateSwitch: late ? workspace : null,
    user: nextUser,
    workspace,
    inboxCount: 0,
    signingOut: false,
    signOutFailed: null,
    ...(principalChanged || !nextUser
      ? { workspaces: workspace ? [workspace] : [], workspacesListed: false, switcher: null }
      : { workspaces: s.workspacesListed ? s.workspaces : workspace ? [workspace] : [] }),
  });
  clearDock();
  resetScopedStatus();
}

/**
 * The session layer's answer to "which workspace is active?" after a switch left it
 * unconfirmed (or at any time). Clears the marker and releases held side effects. If the
 * server says another workspace is active, the previous workspace's data is cleared first.
 */
export function confirmActiveWorkspace(active: SessionWorkspace, clearScopedData: () => void = clearRegistered): void {
  const s = useSession.getState();
  generation++;
  if (s.workspace?.id === active.id) {
    // A timed-out switch that ended meanwhile: only now is it known that the person is still here.
    useSession.setState({ ...switchState, workspace: active, switchFailed: takeLateEnding() });
    return;
  }
  lastTimedOut = null;
  useSession.setState({ ...switchState, workspace: active, inboxCount: 0 });
  clearScopedData();
  clearDock();
  resetScopedStatus();
}

export type SwitchResult = "switched" | "unchanged" | "failed" | "discarded";

type Answer = SessionWorkspace | "timeout" | { error: unknown };

/** Resolves with the switcher's answer, or with why there is none; never rejects. */
function settle(call: Promise<SessionWorkspace>, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    call
      .then(
        (ws) => resolve(ws),
        (error: unknown) => resolve({ error }),
      )
      .finally(() => clearTimeout(timer));
  });
}

const isWorkspace = (a: Answer): a is SessionWorkspace => typeof a === "object" && "id" in a;

/**
 * Switch workspace. Workspace-scoped data (query cache, dock, counts, status banners) is
 * cleared before the server call, and the shell renders a skeleton until the new
 * workspace is known, so the previous workspace's content is never shown while switching.
 *
 * Only the requested workspace is accepted. Otherwise the shell returns to the current
 * workspace's view with its count and dock restored, and:
 * - a definite refusal says the user is still in the current workspace;
 * - any other outcome (error, different answer, no answer within `timeoutMs`) marks the
 *   active workspace unconfirmed until the session layer confirms it. A late answer naming
 *   the target is applied with a notice. A late refusal, or the host's word that it gave the
 *   switch up, is told once the active workspace is confirmed.
 * Any other result that arrives after sign-out, an account change or a confirmation is discarded.
 * While unconfirmed, choosing the current workspace again re-runs the switch to settle it.
 */
export async function switchWorkspace(
  target: SessionWorkspace,
  clearScopedData: () => void,
  timeoutMs: number = LOAD_TIMEOUT_MS,
): Promise<SwitchResult> {
  const before = useSession.getState();
  if (before.switchingTo || (before.workspace?.id === target.id && !before.workspaceUnconfirmed)) return "unchanged";
  const switcher = before.switcher;
  if (!switcher) return "failed";
  const mine = ++generation;
  lastTimedOut = null;
  const { apps, activeId, installed } = useDock.getState();
  useSession.setState({ switchingTo: target, switchFailed: null, lateSwitch: null, inboxCount: 0 });
  clearScopedData();
  resetScopedStatus();
  // The executor calls the switcher right away; a synchronous throw becomes an error answer.
  const call = new Promise<SessionWorkspace>((answer) => answer(switcher(target.id)));
  const answer = await settle(call, timeoutMs);
  if (mine !== generation) return "discarded";
  if (isWorkspace(answer) && answer.id === target.id) {
    useSession.setState({ ...switchState, workspace: answer });
    return "switched";
  }
  const reason: SwitchFailure =
    answer === "timeout"
      ? "timeout"
      : isWorkspace(answer)
        ? "mismatch"
        : answer.error instanceof WorkspaceSwitchRefused
          ? "refused"
          : "failed";
  // Restore the dock while the skeleton is still up, so saved pins are never overwritten.
  useDock.setState({ apps, activeId, installed });
  useSession.setState({
    switchingTo: null,
    inboxCount: before.inboxCount,
    switchFailed: { target, reason },
    workspaceUnconfirmed: reason !== "refused",
  });
  if (reason === "timeout") {
    const choice: TimedOutChoice = { target, ended: null };
    lastTimedOut = choice;
    const waited = { id: target.id };
    overdue.add(waited);
    const answered = () => overdue.delete(waited);
    call.then(answered, answered);
    call.then(
      (late) => {
        if (mine !== generation || late.id !== target.id) return;
        confirmActiveWorkspace(late, clearScopedData);
        useSession.setState({ lateSwitch: late });
      },
      (error: unknown) => {
        // Any other error leaves the outcome unknown, and so nothing to tell.
        if (lastTimedOut !== choice) return;
        if (error instanceof WorkspaceSwitchRefused) choice.ended = "refused";
        else if (error instanceof WorkspaceSwitchIncomplete) choice.ended = "incomplete";
        else return;
        if (!useSession.getState().workspaceUnconfirmed) useSession.setState({ switchFailed: takeLateEnding() });
      },
    );
  }
  return "failed";
}

/**
 * Sign out of this client. Placeholder until the session API exists: it runs the
 * session-end routine (which stops device control) and clears the query cache.
 * Credentials never live in UI code, so there is nothing else to revoke from here.
 */
export function signOut(clearScopedData: () => void = clearRegistered): void {
  resetSessionState(null);
  clearScopedData();
}

/** Clears everything scoped to the current workspace: server data cache, pinned and installed mini-apps. */
export function useClearWorkspaceData(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.cancelQueries();
    queryClient.clear();
    clearDock();
  }, [queryClient]);
}

/** Lets the routines above clear the query cache from outside React. Mounted once by `App`. */
export function ScopedDataRegistrar(): null {
  const clear = useClearWorkspaceData();
  useEffect(() => {
    registeredClearer = clear;
    return () => {
      if (registeredClearer === clear) registeredClearer = () => {};
    };
  }, [clear]);
  return null;
}
