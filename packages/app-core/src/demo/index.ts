import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  type Transport,
} from "@dewee/core";
import { appAgentBrainUrl } from "@dewee/ui";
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
  useSession.getState().setInboxCount(4);
  // Dock ids match the app catalog ids; only installed apps are pinned. The same list is
  // the installed catalog that saved pins are restored against.
  const installed: DockApp[] = [
    { id: "kho", name: "Kho hàng", mono: "KHO", color: "oklch(0.46 0.22 277)", trust: "official", href: "/chat" },
    { id: "lich", name: "Lịch", mono: "LỊCH", color: "oklch(0.50 0.14 250)", trust: "official", href: "/apps/lich" },
    { id: "don-hang", name: "Đơn hàng", mono: "ĐƠN", color: "oklch(0.48 0.12 155)", trust: "official", href: "/apps/don-hang" },
    { id: "ghi-chu", name: "Ghi chú", mono: "GHI", color: "oklch(0.45 0.08 70)", trust: "official", href: "/apps/ghi-chu" },
    { id: "agentbrain", name: "AgentBrain", mono: "AB", iconUrl: appAgentBrainUrl, trust: "community", href: "/apps/agentbrain" },
  ];
  useDock.getState().setApps(installed);
  useDock.getState().setInstalled(installed);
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
