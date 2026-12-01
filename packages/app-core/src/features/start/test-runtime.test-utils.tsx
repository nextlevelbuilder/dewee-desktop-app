import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, type Locale, memoryStorage } from "@dewee/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { type ReactElement, StrictMode } from "react";
import { createMemoryRouter, Outlet, type RouteObject, RouterProvider } from "react-router";
import { vi } from "vitest";
import type { Platform, Runtime } from "../../runtime";
import { RuntimeProvider } from "../../runtime";
import { startDemo } from "./demo-registry";
import { SessionObserver } from "./session-observer";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "./sign-in-adapter";
import { type ServerChoice, type ServerInfo, type SignedInAccount, SignInFailure } from "./sign-in-flow";
// Registers the start demo content, as the demo module loader does in demo builds.
import "./demo";

/** Display identities for tests (the same sample identity the demo runtime uses). */
export const TEST_USER = { id: "demo-duy", name: "Duy" };
export const TEST_WORKSPACE = { id: "demo-ws", name: "Nhà Sách Mây", region: "sg-1" };

/** Test-only runtime: in-memory preferences, no network, recorded external opens. */
export function createTestRuntime(opts: { demo: boolean; platform?: Platform; locale?: Locale }) {
  const opened: string[] = [];
  const runtime: Runtime = {
    platform: opts.platform ?? "desktop",
    demo: opts.demo,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(opts.demo ? DEMO_CAPABILITIES : {}, "gated"),
    preferences: createPreferences(memoryStorage(), opts.locale ?? "en"),
    openExternal: (url) => void opened.push(url),
  };
  return { runtime, opened };
}

/**
 * Render `element` at `path` in StrictMode (as both apps do) with a memory router.
 * `routes` adds more screens; any other path renders a marker.
 */
export function renderScreen(
  runtime: Runtime,
  element: ReactElement,
  path = "/",
  opts: { routes?: RouteObject[]; adapter?: SignInAdapter; state?: unknown } = {},
) {
  const probe: { queryClient: QueryClient | null } = { queryClient: null };
  // Same shape as the app: every route renders under the session observer.
  const root = (
    <SessionObserver>
      <QueryClientProbe into={probe} />
      <Outlet />
    </SessionObserver>
  );
  const children = [{ path, element }, ...(opts.routes ?? []), { path: "*", element: <output data-testid="navigated" /> }];
  const router = createMemoryRouter([{ element: root, children }], { initialEntries: [{ pathname: path, state: opts.state }] });
  const app = <RouterProvider router={router} />;
  const view = render(
    <StrictMode>
      <RuntimeProvider runtime={runtime}>
        {opts.adapter ? <SignInAdapterProvider adapter={opts.adapter}>{app}</SignInAdapterProvider> : app}
      </RuntimeProvider>
    </StrictMode>,
  );
  return { ...view, router, queryClient: () => probe.queryClient as QueryClient };
}

/** Hands the runtime's query client to a test, to seed and inspect account-scoped cache. */
function QueryClientProbe({ into }: { into: { queryClient: QueryClient | null } }) {
  into.queryClient = useQueryClient();
  return null;
}

export const TEST_ACCOUNT: SignedInAccount = {
  id: "acc-test",
  user: { id: "u-test", name: "Lan" },
  workspace: { id: "ws-test", name: "Test Workspace" },
  server: "cloud",
  where: "sg-1",
};

export function testServer(origin: string, kind: ServerChoice["kind"], over: Partial<ServerInfo> = {}): ServerInfo {
  return {
    origin,
    host: new URL(origin).host,
    kind,
    version: "4.2",
    requiredVersion: "4.0",
    compatible: true,
    signInMethod: "Dewee account",
    privateCa: false,
    ...over,
  };
}

/**
 * A host adapter double with a real session store. By default discovery succeeds,
 * `begin` waits (2 s link) until aborted, and sign-out succeeds; override any method.
 */
export function createFakeAdapter(over: Partial<SignInAdapter> = {}, initial: SignInSession = { status: "signed-out" }) {
  let session = initial;
  const listeners = new Set<() => void>();
  const signals: AbortSignal[] = [];
  const setSession = (next: SignInSession) => {
    session = next;
    for (const listener of listeners) listener();
  };
  const adapter: SignInAdapter = {
    discover: async (origin, kind) => testServer(origin, kind),
    begin: (_server, { signal, onWaiting }) => {
      signals.push(signal);
      onWaiting(Date.now() + 2000);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
    reopen: vi.fn(),
    listAccounts: async () => [],
    switchTo: async () => {
      throw new SignInFailure("failed");
    },
    getSession: () => session,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signOut: vi.fn(async () => setSession({ status: "signed-out" })),
    ...over,
  };
  return { adapter, signals, setSession };
}

/** Puts the simulated demo session back on the sample account after a test signed out or switched. */
export async function restoreDemoSession(): Promise<void> {
  const { signIn } = await startDemo();
  const session = signIn.getSession();
  if (session.status === "signed-out" || session.account.id !== "acc-cloud") {
    await signIn.switchTo("acc-cloud", new AbortController().signal);
  }
}

/** jsdom lacks matchMedia; screens read it for theme and motion preferences. */
export function stubMatchMedia(): void {
  if (typeof window.matchMedia === "function") return;
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}
