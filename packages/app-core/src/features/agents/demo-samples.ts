import type { Locale } from "@dewee/core";

/**
 * UI-only sample data for features that have no allowlisted RPC method yet
 * (agent outcome metrics, permission tiers, knowledge sources, DevBox sessions).
 * Screens render it only when `useRuntime().demo` is true, next to a DEMO DATA
 * marker; a real runtime shows an explained unavailable state instead.
 */

export type Localized = Record<Locale, string>;

export interface AgentStatsSample {
  accepted30d: number;
  firstPassPct: number;
  costPerAccepted: number;
}

export const demoAgentStats: Record<string, AgentStatsSample> = {
  quote: { accepted30d: 31, firstPassPct: 84, costPerAccepted: 4_200 },
  super: { accepted30d: 46, firstPassPct: 79, costPerAccepted: 4_650 },
  code: { accepted30d: 10, firstPassPct: 70, costPerAccepted: 9_600 },
};

export type PermissionTier = "allowed" | "asks" | "never";

export interface PermissionSample {
  label: Localized;
  tier: PermissionTier;
}

const p = (en: string, vi: string, tier: PermissionTier): PermissionSample => ({ label: { en, vi }, tier });

export const demoPermissions: Record<string, PermissionSample[]> = {
  quote: [
    p("Kho hàng mini-app · read", "Mini-app Kho hàng · xem", "allowed"),
    p("Google Sheets · read", "Google Sheets · xem", "allowed"),
    p("Send email", "Gửi email", "asks"),
    p("Payments", "Thanh toán", "never"),
  ],
  super: [
    p("Đơn hàng mini-app · read", "Mini-app Đơn hàng · xem", "allowed"),
    p("Knowledge · whole workspace", "Tri thức · toàn workspace", "allowed"),
    p("Refunds", "Hoàn tiền", "asks"),
    p("Payments", "Thanh toán", "never"),
  ],
  code: [
    p("DevBox web-nhasach · run tests", "DevBox web-nhasach · chạy test", "allowed"),
    p("Push to GitHub", "Đẩy lên GitHub", "asks"),
    p("Production deploy", "Triển khai production", "never"),
  ],
};

export type SourceKind = "policies" | "catalog" | "room-files" | "private";
export type Visibility = { kind: "workspace" } | { kind: "room"; room: string } | { kind: "only-you" } | { kind: "partner"; room: string };

export interface KnowledgeSourceSample {
  id: string;
  name: string;
  kind: SourceKind;
  /** Connector detail shown under the name, e.g. a synced sheet. */
  via?: "google-sheets";
  items?: number;
  visibleTo: Visibility;
  /** Agent names; empty means no agent reads it, "all" means every workspace agent. */
  usedBy: string[] | "all";
  partnerReader?: string;
  updatedMinutesAgo: number;
}

export const demoKnowledgeSources: KnowledgeSourceSample[] = [
  {
    id: "doi-tra",
    name: "Chính sách đổi trả 2026.pdf",
    kind: "policies",
    visibleTo: { kind: "workspace" },
    usedBy: ["Super Agent", "Quote Agent"],
    updatedMinutesAgo: 2 * 24 * 60,
  },
  {
    id: "bang-gia",
    name: "Bảng giá NXB Q4",
    kind: "catalog",
    via: "google-sheets",
    visibleTo: { kind: "room", room: "ops-đơn-hàng" },
    usedBy: ["Quote Agent"],
    updatedMinutesAgo: 10,
  },
  {
    id: "ban-chay",
    name: "Danh mục sách bán chạy",
    kind: "catalog",
    items: 1204,
    visibleTo: { kind: "workspace" },
    usedBy: "all",
    updatedMinutesAgo: 3 * 60,
  },
  { id: "ghi-chu", name: "Ghi chú cá nhân", kind: "private", visibleTo: { kind: "only-you" }, usedBy: [], updatedMinutesAgo: 7 * 24 * 60 },
  {
    id: "hop-dong",
    name: "Hợp đồng Giao Vận Nhanh",
    kind: "room-files",
    visibleTo: { kind: "partner", room: "giao-vận-shared" },
    usedBy: [],
    partnerReader: "Dispatch Bot",
    updatedMinutesAgo: 26 * 60,
  },
];

export type SessionState = "attached" | "needs-you" | "detached";

export interface DevboxSessionSample {
  id: string;
  runtime: string;
  mode: "TUI" | "CHAT";
  state: SessionState;
}

export const demoDevbox = {
  name: "web-nhasach",
  isolation: "gVisor",
  region: "sg-1",
  leaseGeneration: 7,
  vcpu: 4,
  memoryGb: 8,
  diskPct: 31,
  idleSleepMin: 30,
  cols: 120,
  rows: 38,
  sessions: [
    { id: "claude", runtime: "claude", mode: "TUI", state: "attached" },
    { id: "codex", runtime: "codex", mode: "CHAT", state: "needs-you" },
    { id: "bash", runtime: "bash", mode: "TUI", state: "detached" },
  ] satisfies DevboxSessionSample[],
};

export type TerminalLineKind = "prompt" | "step" | "del" | "add" | "pass" | "ask";

export interface TerminalLine {
  id: string;
  kind: TerminalLineKind;
  text: string;
}

/** Terminal content is not localised: it is what the program printed. */
export const demoTerminal: TerminalLine[] = [
  { id: "t1", kind: "prompt", text: "~/web-nhasach (fix/combo-cart) $ claude" },
  { id: "t2", kind: "step", text: "Reading src/cart/combo.ts, src/cart/total.ts" },
  { id: "t3", kind: "step", text: "Combo discount applied twice when bundle has a gift item." },
  { id: "t4", kind: "del", text: "-  total -= combo.discount * items.length" },
  { id: "t5", kind: "add", text: "+  total -= combo.discount" },
  { id: "t6", kind: "pass", text: "pnpm test cart · 42 passed (3.1s)" },
  { id: "t7", kind: "ask", text: "? Run database migration on staging?  [y/N]" },
];

export const demoRoom = {
  name: "web-nhasach",
  members: 3,
  agent: "Code Agent",
  requestTime: "14:02",
  resultTime: "14:03",
  request: "Checkout lỗi khi giỏ có combo Tết. @Code Agent xem giúp trong devbox nhé.",
  resultFile: "src/cart/combo.ts",
  testsPassed: 42,
};

export const demoCodingChat = {
  runtime: "codex",
  avatar: "X",
  instruction: "Thêm test cho combo có quà tặng, rồi mở PR.",
  events: [
    { id: "e1", text: "read src/cart/combo.test.ts" },
    { id: "e2", text: "edit src/cart/combo.test.ts  +24 −0" },
  ],
  testResult: "pnpm test cart · 43 passed",
  command: "git push origin fix/combo-cart && gh pr create",
  networkAllow: "github.com",
  artifact: { files: 2, added: 31, removed: 1 },
};
