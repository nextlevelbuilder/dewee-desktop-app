/**
 * UI-only sample data for the start screens (sign in, onboarding, home). There is
 * no client RPC method behind any of it yet, so nothing here is registered as a
 * transport handler. Screens render it only when `useRuntime().demo` is true and
 * always next to a DEMO DATA marker. Hosts use the reserved `.example` domain.
 */

/** Same sample identity the demo runtime starts with (see createDemoParts). */
export const DEMO_USER = { id: "demo-duy", name: "Duy" } as const;
export const DEMO_WORKSPACE = { id: "demo-ws", name: "Nhà Sách Mây", region: "sg-1" } as const;

export interface DemoAccount {
  id: string;
  user: { id: string; name: string };
  workspace: { id: string; name: string; region?: string };
  server: "cloud" | "self-hosted";
  /** Region code for Dewee Cloud, host name for a self-hosted server. */
  where: string;
}

export const DEMO_ACCOUNTS: readonly DemoAccount[] = [
  { id: "acc-cloud", user: DEMO_USER, workspace: DEMO_WORKSPACE, server: "cloud", where: "sg-1" },
  {
    id: "acc-self",
    user: { id: "demo-duy-minhan", name: "Duy" },
    workspace: { id: "demo-ws-minhan", name: "Công ty Minh An" },
    server: "self-hosted",
    where: "dewee.minhan.example",
  },
];

export interface DemoDiscovery {
  version: string;
  compatible: boolean;
  signInMethod: string;
  privateCa: boolean;
  fingerprint: string;
}

/** Discovery result for any address in demo mode. Not a real handshake. */
export function demoDiscovery(server: "cloud" | "self-hosted"): DemoDiscovery {
  return {
    version: "4.2",
    compatible: true,
    signInMethod: server === "cloud" ? "Dewee account" : "Company SSO",
    privateCa: server === "self-hosted",
    fingerprint: "SHA-256 0A:1B…E9",
  };
}

export const DEMO_REGIONS = [
  { id: "sg-1", label: "Singapore (sg-1)", closest: true },
  { id: "jp-1", label: "Tokyo (jp-1)", closest: false },
] as const;

export const DEMO_INVITES = [{ id: "inv-1", workspace: "Công ty Minh An" }] as const;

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
  rooms: { id: string; name: string; badge: { kind: "task" } | { kind: "unread"; count: number } | { kind: "shared" }; to: string }[];
  suggestions: { id: string; name: string; summary: string; to: string }[];
}

export const DEMO_HOME: HomeSummary = {
  needsYou: [
    { id: "n1", kind: "approval", title: "Gửi báo giá cho khách sỉ", at: "11:00", to: "/inbox" },
    { id: "n2", kind: "question", title: "Chọn kho cho combo Tết", to: "/inbox" },
    { id: "n3", kind: "review", title: "Sửa lỗi giỏ hàng combo", to: "/review" },
    { id: "n4", kind: "blocked", title: "Token Zalo OA đã hết hạn", to: "/design/states" },
  ],
  agents: [
    { id: "a1", name: "Quote Agent", activity: "đang tạo PDF báo giá", status: { kind: "progress", done: 2, total: 4 } },
    { id: "a2", name: "Code Agent", activity: "kiểm thử đã đạt", status: { kind: "review" } },
    { id: "a3", name: "Super Agent", activity: "đang chờ việc", status: { kind: "budget", pct: 38 } },
  ],
  accepted: { count: 12, medianMinutes: 130, last: "Kiểm kê kho HCM" },
  today: [
    { at: "09:00", title: "Họp kho HCM" },
    { at: "14:00", title: "Duyệt kế hoạch Tết" },
    { at: "16:30", title: "Đơn vị vận chuyển lấy hàng" },
  ],
  rooms: [
    { id: "ops-don-hang", name: "ops-đơn-hàng", badge: { kind: "task" }, to: "/chat/ops-don-hang" },
    { id: "marketing-tet", name: "marketing-tết", badge: { kind: "unread", count: 3 }, to: "/chat/marketing-tet" },
    { id: "giao-van-shared", name: "giao-vận-shared", badge: { kind: "shared" }, to: "/shared/giao-van-shared" },
  ],
  suggestions: [{ id: "agentwiki", name: "AgentWiki", summary: "docs and knowledge graph over MCP", to: "/apps/agentwiki/install" }],
};

/** Simulated latency so loading states are visible in previews. */
export function demoDelay<T>(value: T, ms = 450): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}
