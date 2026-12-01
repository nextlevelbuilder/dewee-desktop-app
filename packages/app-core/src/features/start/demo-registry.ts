import type { SignInAdapter } from "./sign-in-adapter";

/**
 * Hand-off point for the start screens' demo content. The content itself lives in
 * `./demo.ts`, which only the demo module loader imports, so stable bundles never
 * contain it. Screens await `startDemo()` only when `useRuntime().demo` is true.
 */

/** Home summary shape. A live source will map server data onto the same shape. */
export interface HomeSummary {
  needsYou: { id: string; kind: "approval" | "question" | "review" | "blocked"; title: string; at?: string; to: string }[];
  agents: {
    id: string;
    name: string;
    activity: string;
    status: { kind: "progress"; done: number; total: number } | { kind: "review" } | { kind: "budget"; pct: number };
  }[];
  /** `last` names the most recently accepted result. */
  accepted: { count: number; medianMinutes: number; last: string };
  today: { at: string; title: string }[];
  /** Name of the calendar app the Today items come from. */
  todaySource: string;
  rooms: { id: string; name: string; badge: { kind: "task" } | { kind: "unread"; count: number } | { kind: "shared" }; to: string }[];
  suggestions: { id: string; name: string; summary: string; to: string }[];
}

/** Choices for the onboarding workspace step. */
export interface WorkspaceOptions {
  regions: readonly { id: string; label: string; closest: boolean }[];
  invites: readonly { id: string; workspace: string }[];
}

export interface CreatedWorkspace {
  id: string;
  name: string;
  region: string;
}

export interface StartDemo {
  /** Sample self-hosted address prefilled on the sign-in screen. */
  sampleServer: string;
  home(): Promise<HomeSummary>;
  workspaceOptions(): Promise<WorkspaceOptions>;
  /**
   * Idempotent by `key`: the same key always returns the same workspace, so pressing
   * twice or retrying after a failure never creates two.
   */
  createWorkspace(input: { name: string; region: string; key: string }, signal: AbortSignal): Promise<CreatedWorkspace>;
  joinWorkspace(input: { inviteId: string; key: string }, signal: AbortSignal): Promise<CreatedWorkspace>;
  /** A second signed-in device shown in the Settings sessions list. */
  otherDevice: { name: string; daysAgo: number };
  signIn: SignInAdapter;
}

let resolveDemo: (demo: StartDemo) => void = () => {};
const ready = new Promise<StartDemo>((resolve) => {
  resolveDemo = resolve;
});

export function registerStartDemo(demo: StartDemo): void {
  resolveDemo(demo);
}

/**
 * Resolves once the demo module has loaded. Call only in a demo runtime. A stable
 * build never loads that module, so it rejects at once instead of waiting forever.
 */
export function startDemo(): Promise<StartDemo> {
  if (!(import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1")) {
    return Promise.reject(new Error("Demo content is not part of this build"));
  }
  return ready;
}
