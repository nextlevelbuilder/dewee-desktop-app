export const WORKSPACE_NAME_MAX = 60;

export type NameCheck = { ok: true; name: string } | { ok: false; reason: "empty" | "too-long" };

/** Trim and collapse whitespace; refuse empty or overly long names. */
export function checkWorkspaceName(input: string): NameCheck {
  const name = input.trim().replace(/\s+/g, " ");
  if (!name) return { ok: false, reason: "empty" };
  if ([...name].length > WORKSPACE_NAME_MAX) return { ok: false, reason: "too-long" };
  return { ok: true, name };
}

export interface CreatedWorkspace {
  id: string;
  name: string;
  region: string;
}

/**
 * Demo stand-in for an idempotent create: the same key always yields the same
 * workspace, so pressing twice (or retrying after a timeout) never makes two.
 */
export function createIdempotentCreator(make: (name: string, region: string, key: string) => CreatedWorkspace) {
  const byKey = new Map<string, CreatedWorkspace>();
  return (name: string, region: string, key: string): CreatedWorkspace => {
    const existing = byKey.get(key);
    if (existing) return existing;
    const created = make(name, region, key);
    byKey.set(key, created);
    return created;
  };
}

export interface SetupStep {
  id: "workspace" | "provider" | "teammates" | "channel" | "apps";
  done: boolean;
}

/** Readiness shown as "n / m ready". */
export function readiness(steps: readonly SetupStep[]): { ready: number; total: number } {
  return { ready: steps.filter((s) => s.done).length, total: steps.length };
}
