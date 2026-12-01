import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  type Transport,
} from "@dewee/core";
import { appAgentBrainUrl, appAgentWikiUrl } from "@dewee/ui";
import { useDock } from "../shell/mini-app-dock";
import { useSession } from "../shell/session";

/**
 * Demo mode: the fictional bookstore workspace from the approved design, rendered
 * with a visible DEMO DATA marker. For previews and design review only; never
 * enabled in production builds and never mixed with a real server connection.
 */
export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {};

/** Feature modules add their demo fixtures here. */
export function registerDemoHandlers(handlers: Partial<Record<ClientMethod, FixtureHandler>>): void {
  Object.assign(demoHandlers, handlers);
}

type DemoModule = { demoHandlers?: Partial<Record<ClientMethod, FixtureHandler>> };

/**
 * Each feature or screen folder may colocate a `demo.ts` exporting `demoHandlers`.
 * They are collected here so feature work never edits this shared file, and they are
 * only loaded once a demo runtime is actually created.
 */
const demoModules = import.meta.glob<DemoModule>(["../features/*/demo.ts", "../screens/*/demo.ts"]);

export async function loadDemoModules(): Promise<void> {
  const mods = await Promise.all(Object.values(demoModules).map((load) => load()));
  for (const mod of mods) if (mod.demoHandlers) registerDemoHandlers(mod.demoHandlers);
}

export function createDemoParts() {
  const ready = loadDemoModules();
  useSession.getState().setSession({ id: "demo-duy", name: "Duy" }, { id: "demo-ws", name: "Nhà Sách Mây", region: "sg-1" });
  useSession.getState().setInboxCount(4);
  useDock.getState().setApps([
    { id: "kho", name: "Kho hàng", mono: "KHO", color: "oklch(0.46 0.22 277)", trust: "official", href: "/chat" },
    { id: "lich", name: "Lịch", mono: "LỊCH", color: "oklch(0.50 0.14 250)", trust: "official", href: "/apps/lich" },
    { id: "don", name: "Đơn hàng", mono: "ĐƠN", color: "oklch(0.48 0.12 155)", trust: "official", href: "/apps/don-hang" },
    { id: "ghi", name: "Ghi chú", mono: "GHI", color: "oklch(0.45 0.08 70)", trust: "official", href: "/apps/ghi-chu" },
    { id: "agentbrain", name: "AgentBrain", mono: "AB", iconUrl: appAgentBrainUrl, trust: "community", href: "/apps/agentbrain" },
    { id: "agentwiki", name: "AgentWiki", mono: "AW", iconUrl: appAgentWikiUrl, trust: "community", href: "/apps/agentwiki/install" },
  ]);
  const fixture = createFixtureTransport(demoHandlers);
  const transport: Transport = {
    ...fixture,
    // Wait for colocated fixtures so the first query never races module loading.
    request: async (method, params) => {
      await ready;
      return fixture.request(method, params);
    },
  };
  return {
    transport,
    capabilities: createCapabilities(DEMO_CAPABILITIES),
  };
}
