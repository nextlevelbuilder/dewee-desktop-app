import type { ClientMethod, FixtureHandler } from "@dewee/core";

/**
 * Demo fixtures for the agent profile and usage screens: the fictional bookstore
 * workspace "Nhà Sách Mây". Served only by the fixture transport of a demo runtime,
 * which every screen marks with DEMO DATA. Shapes mirror what `model.ts` reads.
 */

const AGENTS = [
  { id: "quote", displayName: "Quote Agent", status: "active", isRunning: true },
  { id: "super", displayName: "Super Agent", status: "active", isRunning: false },
  { id: "code", displayName: "Code Agent", status: "active", isRunning: false },
  { id: "dispatch", displayName: "Dispatch Bot", status: "active", isRunning: false, partner: { name: "Giao Vận Nhanh" } },
];

const IDENTITIES: Record<string, Record<string, unknown>> = {
  quote: {
    id: "quote",
    displayName: "Quote Agent",
    description: "Drafts supplier and customer quotes from stock, price sheets and email.",
    owner: "Duy",
    version: 7,
    model: "default",
    replyRule: "mentioned",
    rooms: ["ops-đơn-hàng", "giao-vận-shared"],
    dailyBudget: 200_000,
    currency: "VND",
  },
  super: {
    id: "super",
    displayName: "Super Agent",
    description: "Answers questions about orders, stock and store policies for the whole team.",
    owner: "Duy",
    version: 12,
    model: "default",
    replyRule: "coordinator",
    rooms: ["chung", "ops-đơn-hàng"],
    dailyBudget: 250_000,
    currency: "VND",
  },
  code: {
    id: "code",
    displayName: "Code Agent",
    description: "Fixes and tests the bookstore website inside an isolated DevBox.",
    owner: "Duy",
    version: 3,
    model: "default",
    replyRule: "mentioned",
    rooms: ["web-nhasach"],
    dailyBudget: 150_000,
    currency: "VND",
  },
  dispatch: {
    id: "dispatch",
    displayName: "Dispatch Bot",
    description: "Partner agent from Giao Vận Nhanh that books deliveries in the shared room.",
    replyRule: "mentioned",
    rooms: ["giao-vận-shared"],
  },
};

/** `skills.list` has no agent filter: it returns the skills visible in the workspace. */
const SKILLS = [
  { name: "price-sheet-lookup", enabled: true },
  { name: "quote-draft", enabled: true },
  { name: "order-status", enabled: true },
  { name: "policy-answer", enabled: true },
  { name: "stock-check", enabled: true },
  { name: "repo-read", enabled: true },
  { name: "test-runner", enabled: true },
  { name: "deploy-preview", enabled: false },
  { name: "delivery-booking", enabled: true },
];

const USAGE: Record<string, Record<string, unknown>> = {
  "this-month": {
    currency: "VND",
    periodStart: "2026-11-01T00:00:00+07:00",
    spent: 512_000,
    cap: 1_000_000,
    acceptedTasks: 87,
    costPerAccepted: 5_900,
    failedOrRetried: 6,
    breakdown: [
      { id: "quote", label: "Quote Agent", kind: "agent", amount: 182_000 },
      { id: "super", label: "Super Agent", kind: "agent", amount: 214_000 },
      { id: "code", label: "Code Agent", kind: "agent", amount: 96_000 },
      { id: "devbox", label: "DevBox compute", kind: "devbox", amount: 20_000 },
      { id: "mini-apps", label: "Mini-apps (community)", kind: "mini-apps", amount: 0 },
    ],
  },
  "last-month": {
    currency: "VND",
    periodStart: "2026-10-01T00:00:00+07:00",
    spent: 846_000,
    cap: 1_000_000,
    acceptedTasks: 112,
    costPerAccepted: 7_550,
    failedOrRetried: 9,
    breakdown: [
      { id: "quote", label: "Quote Agent", kind: "agent", amount: 301_000 },
      { id: "super", label: "Super Agent", kind: "agent", amount: 362_000 },
      { id: "code", label: "Code Agent", kind: "agent", amount: 141_000 },
      { id: "devbox", label: "DevBox compute", kind: "devbox", amount: 42_000 },
      { id: "mini-apps", label: "Mini-apps (community)", kind: "mini-apps", amount: 0 },
    ],
  },
};

function param(params: unknown, key: string): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const v: unknown = Object.getOwnPropertyDescriptor(params, key)?.value;
  return typeof v === "string" ? v : undefined;
}

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {
  "agents.list": () => ({ agents: AGENTS }),
  // Like the Gateway, an unknown id gets a minimal record rather than an error;
  // the screen decides existence from the roster.
  "agent.identity.get": (params) => {
    const agentId = param(params, "agentId") ?? "";
    return IDENTITIES[agentId] ?? { agentId };
  },
  "skills.list": () => ({ skills: SKILLS }),
  "usage.summary": (params) => USAGE[param(params, "period") ?? "this-month"] ?? USAGE["this-month"],
  "quota.usage": () => ({ currency: "VND", monthlyCap: 1_000_000, perAgentDaily: 200_000, atLimit: "pause-agents" }),
};
