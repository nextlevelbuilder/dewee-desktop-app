import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  type Transport,
} from "@dewee/core";
import { appAgentBrainUrl, appAgentWikiUrl } from "@dewee/ui";
import { DEMO_ACCOUNT_IDS } from "../features/start/demo";
import { onAccountSignedIn } from "../features/start/session-observer";
import { type DockApp, useDock } from "../shell/mini-app-dock";
import { useSession } from "../shell/session";

/**
 * Demo mode: the fictional bookstore workspace from the approved design, rendered
 * with a visible DEMO DATA marker. For previews and design review only; never
 * enabled in production builds and never mixed with a real server connection.
 */
export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {};

/**
 * Feature modules add their demo fixtures here. Each method has one owner: a second
 * registration for the same method is a lane conflict and fails loudly instead of
 * silently replacing the first fixture.
 */
export function registerDemoHandlers(handlers: Partial<Record<ClientMethod, FixtureHandler>>, source = "demo module"): void {
  for (const [method, handler] of Object.entries(handlers) as [ClientMethod, FixtureHandler][]) {
    if (demoHandlers[method] && demoHandlers[method] !== handler) {
      throw new Error(`Duplicate demo handler for ${method} in ${source}`);
    }
    demoHandlers[method] = handler;
  }
}

type DemoModule = { demoHandlers?: Partial<Record<ClientMethod, FixtureHandler>> };

/**
 * Each feature or screen folder may colocate a `demo.ts` exporting `demoHandlers`.
 * They are collected here so feature work never edits this shared file, and they are
 * only loaded once a demo runtime is actually created.
 */
const demoModules = import.meta.glob<DemoModule>(["../features/*/demo.ts", "../screens/*/demo.ts"]);

export async function loadDemoModules(): Promise<void> {
  const entries = Object.entries(demoModules);
  const mods = await Promise.all(entries.map(([, load]) => load()));
  mods.forEach((mod, i) => {
    if (mod.demoHandlers) registerDemoHandlers(mod.demoHandlers, entries[i]?.[0]);
  });
}

const DEMO_APPS = {
  kho: { id: "kho", name: "Kho hàng", mono: "KHO", color: "oklch(0.46 0.22 277)", trust: "official", href: "/chat" },
  lich: { id: "lich", name: "Lịch", mono: "LỊCH", color: "oklch(0.50 0.14 250)", trust: "official", href: "/apps/lich" },
  don: { id: "don", name: "Đơn hàng", mono: "ĐƠN", color: "oklch(0.48 0.12 155)", trust: "official", href: "/apps/don-hang" },
  ghi: { id: "ghi", name: "Ghi chú", mono: "GHI", color: "oklch(0.45 0.08 70)", trust: "official", href: "/apps/ghi-chu" },
  agentbrain: { id: "agentbrain", name: "AgentBrain", mono: "AB", iconUrl: appAgentBrainUrl, trust: "community", href: "/apps/agentbrain" },
  agentwiki: {
    id: "agentwiki",
    name: "AgentWiki",
    mono: "AW",
    iconUrl: appAgentWikiUrl,
    trust: "community",
    href: "/apps/agentwiki/install",
  },
} satisfies Record<string, DockApp>;

/** The demo account the runtime starts signed in as. */
const DEMO_START_ACCOUNT = DEMO_ACCOUNT_IDS.cloud;

/** Each demo account's own shell state: its workspace's dock and inbox badge. */
const DEMO_SHELL: Readonly<Record<string, { inboxCount: number; dock: readonly DockApp[] }>> = {
  [DEMO_ACCOUNT_IDS.cloud]: {
    inboxCount: 4,
    dock: [DEMO_APPS.kho, DEMO_APPS.lich, DEMO_APPS.don, DEMO_APPS.ghi, DEMO_APPS.agentbrain, DEMO_APPS.agentwiki],
  },
  [DEMO_ACCOUNT_IDS.selfHosted]: { inboxCount: 1, dock: [DEMO_APPS.don, DEMO_APPS.ghi] },
};

/**
 * Fill the dock and inbox badge for one demo account. An account without demo shell
 * state (a simulated sign-in to another server) keeps the empty shell the session
 * observer left, so nothing from another account appears.
 */
export function seedDemoShell(accountId: string): void {
  const shell = DEMO_SHELL[accountId];
  if (!shell) return;
  useSession.getState().setInboxCount(shell.inboxCount);
  useDock.getState().setApps([...shell.dock]);
  // The demo catalog: saved pins are restored against these apps.
  useDock.getState().setInstalled([...shell.dock]);
}

export function createDemoParts() {
  // A fixture module that fails to load must surface as a request error, not as an
  // unhandled rejection or a silently empty screen.
  const ready = loadDemoModules().then(
    () => undefined,
    (error: unknown) => {
      console.error("Demo fixtures failed to load", error);
      return error instanceof Error ? error : new Error(String(error));
    },
  );
  useSession.getState().setServer("demo");
  useSession.getState().setSession({ id: "demo-duy", name: "Duy" }, { id: "demo-ws", name: "Nhà Sách Mây", region: "sg-1" });
  seedDemoShell(DEMO_START_ACCOUNT);
  // Each later sign-in or switch starts from an empty shell; refill it for that account.
  onAccountSignedIn((account) => seedDemoShell(account.id));
  const fixture = createFixtureTransport(demoHandlers);
  const transport: Transport = {
    ...fixture,
    // Wait for colocated fixtures so the first query never races module loading.
    request: async (method, params) => {
      const failure = await ready;
      if (failure) throw failure;
      return fixture.request(method, params);
    },
  };
  return {
    transport,
    capabilities: createCapabilities(DEMO_CAPABILITIES),
  };
}
