import { type ClientMethod, createCapabilities, createFixtureTransport, DEMO_CAPABILITIES, type FixtureHandler } from "@dewee/core";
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

export function createDemoParts() {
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
  return {
    transport: createFixtureTransport(demoHandlers),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
  };
}
