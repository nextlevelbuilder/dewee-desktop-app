import { type SessionState, useSession } from "../../shell/session";

/**
 * Workspace + principal scope for everything this lane caches on the device: drafts,
 * query keys and demo stores. Nothing typed or loaded under one account or workspace
 * is ever shown under another.
 */
export function scopeOf(s: Pick<SessionState, "user" | "workspace">): string {
  return `${s.workspace?.id ?? "-"}:${s.user?.id ?? "-"}`;
}

export function useConversationScope(): string {
  return useSession(scopeOf);
}

/** Runs `onChange` whenever the signed-in account or workspace changes (sign-out included). */
export function onScopeChange(onChange: () => void): () => void {
  let current = scopeOf(useSession.getState());
  return useSession.subscribe((s) => {
    const next = scopeOf(s);
    if (next === current) return;
    current = next;
    onChange();
  });
}
