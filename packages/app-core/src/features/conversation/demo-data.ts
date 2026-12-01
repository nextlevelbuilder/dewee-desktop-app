import { create } from "zustand";
import type { ChatMessage } from "./types";

/**
 * Sample data for the fictional bookstore workspace in demo builds. Generic Vietnamese
 * business content only; it must render only when `useRuntime().demo` is true.
 * Rooms, DMs, threads, pins and presence have no client RPC method yet, so they are
 * UI-only samples here; agent conversations go through the demo transport handlers.
 */

export const DEMO_ME = { id: "demo-duy", name: "Duy" };

/** Today at hh:mm, local time. */
export function todayAt(h: number, m: number): number {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

export const DEMO_AGENTS = [
  { id: "super", name: "Super Agent" },
  { id: "quote", name: "Quote Agent" },
];

export interface DemoRoom {
  id: string;
  name: string;
  sessionKey: string;
  /** Agent that answers when mentioned; others may join via the routing policy. */
  agentId: string;
  people: number;
  agents: number;
  visibility: "private" | "workspace";
  unread?: number;
  hasTask?: boolean;
  shared?: boolean;
  /** Rooms that live on another canonical page. */
  href?: string;
}

const SEED_ROOMS: DemoRoom[] = [
  {
    id: "ops-don-hang",
    name: "ops-đơn-hàng",
    sessionKey: "room:ops-don-hang",
    agentId: "quote",
    people: 4,
    agents: 2,
    visibility: "private",
    hasTask: true,
  },
  {
    id: "marketing-tet",
    name: "marketing-tết",
    sessionKey: "room:marketing-tet",
    agentId: "super",
    people: 6,
    agents: 1,
    visibility: "workspace",
    unread: 3,
  },
  { id: "kho-hcm", name: "kho-hcm", sessionKey: "room:kho-hcm", agentId: "super", people: 3, agents: 1, visibility: "private" },
  {
    id: "web-nhasach",
    name: "web-nhasach",
    sessionKey: "room:web-nhasach",
    agentId: "super",
    people: 2,
    agents: 1,
    visibility: "private",
    href: "/workbench",
  },
  {
    id: "giao-van",
    name: "giao-vận-shared",
    sessionKey: "room:giao-van",
    agentId: "super",
    people: 5,
    agents: 2,
    visibility: "private",
    shared: true,
    href: "/shared/giao-van",
  },
];

interface DemoRoomsState {
  rooms: DemoRoom[];
  add(room: DemoRoom): void;
}

/** Demo rooms, including ones created from New room in this browser session. */
export const useDemoRooms = create<DemoRoomsState>((set) => ({
  rooms: SEED_ROOMS,
  add: (room) => set((s) => ({ rooms: [...s.rooms, room] })),
}));

export interface DemoPeer {
  id: string;
  name: string;
  kind: "person" | "agent" | "group";
  online?: boolean;
  /** Agent DMs are real agent sessions. */
  sessionKey?: string;
  agentId?: string;
  typing?: boolean;
}

export const DEMO_PEERS: DemoPeer[] = [
  { id: "mai", name: "Mai", kind: "person", online: true, typing: true },
  { id: "bao", name: "Bảo", kind: "person" },
  { id: "super", name: "Super Agent", kind: "agent", sessionKey: "dm:super", agentId: "super" },
  { id: "nhom", name: "Mai, Bảo", kind: "group" },
];

export const DEMO_PEOPLE = ["Mai", "Bảo", "Hà", "Tuấn", "Ngọc"];

export interface DemoPin {
  id: string;
  label: string;
  /** Dock app id this pin opens in the mini-app panel. */
  appId?: string;
  href?: string;
  live?: boolean;
}

export const DEMO_PINS: DemoPin[] = [
  { id: "p-stock", label: "Tồn kho HCM · Kho hàng", appId: "kho", live: true },
  { id: "p-plan", label: "Kế hoạch nhập Q4 · Ghi chú", href: "/apps/ghi-chu" },
  { id: "p-wiki", label: "Quy trình nhập hàng · AgentWiki", href: "/apps/agentwiki/install" },
];

interface DemoPinsState {
  pins: DemoPin[];
  add(pin: DemoPin): void;
}

/** Room pins in demo builds; pinning adds to this on-device list only. */
export const useDemoPins = create<DemoPinsState>((set) => ({
  pins: DEMO_PINS,
  add: (pin) => set((s) => (s.pins.some((p) => p.id === pin.id) ? s : { pins: [...s.pins, pin] })),
}));

const me = { kind: "me" as const, name: DEMO_ME.name };
const mai = { kind: "person" as const, name: "Mai" };
const quote = { kind: "agent" as const, name: "Quote Agent" };
const superAgent = { kind: "agent" as const, name: "Super Agent" };

function roomSeed(): ChatMessage[] {
  return [
    {
      id: "m1",
      author: me,
      at: todayAt(9, 12),
      text: "Kho HCM còn 120 cuốn “Đắc Nhân Tâm”. @Quote Agent soạn báo giá nhập thêm 500 cuốn từ NXB, giao trước 10/12 nhé.",
    },
    {
      id: "m2",
      author: quote,
      at: todayAt(9, 12),
      text: "",
      forName: DEMO_ME.name,
      widget: {
        kind: "task",
        taskId: "T-142",
        title: "Báo giá nhập thêm · 500 cuốn",
        traceId: "tr_8f2a",
        steps: [
          { label: "Đọc tồn kho", source: "Kho hàng", status: "done" },
          { label: "Giá nhà cung cấp", source: "MCP sheets", status: "done" },
          { label: "Chờ Duy duyệt gửi", status: "waiting" },
          { label: "Gửi báo giá PDF", status: "pending" },
        ],
      },
    },
    {
      id: "m3",
      author: quote,
      at: todayAt(9, 13),
      text: "",
      forName: DEMO_ME.name,
      widget: {
        kind: "approval",
        deciderId: DEMO_ME.id,
        deciderName: DEMO_ME.name,
        action: "Gửi email báo giá cho nhà cung cấp NXB",
        attachment: "bao-gia-T142.pdf · 2 trang",
        amount: 142_500_000,
        expiresAt: Date.now() + 90 * 60_000,
      },
    },
    {
      id: "m4",
      author: superAgent,
      at: todayAt(9, 20),
      text: "Đây là tồn kho 3 đầu sách bán chạy so với 4 tuần trước:",
      widget: {
        kind: "compare",
        title: "Bán ra và tồn kho · HCM",
        snapshotAt: todayAt(9, 20),
        source: "Kho hàng · xuất POS",
        legend: ["Bán 4 tuần", "Tồn kho"],
        rows: [
          { label: "Đắc Nhân Tâm", a: 88, b: 24 },
          { label: "Nhà Giả Kim", a: 52, b: 82 },
          { label: "Tuổi Trẻ Đáng Giá Bao Nhiêu", a: 40, b: 19 },
        ],
      },
    },
    {
      id: "m5",
      author: mai,
      at: todayAt(9, 31),
      text: "Quy trình nhập hàng mới đây mọi người:",
      widget: {
        kind: "miniapp",
        trust: "community",
        appName: "AgentWiki",
        page: "Quy trình nhập hàng NXB",
        version: "v1.4",
        summary: "Mai cập nhật hôm nay",
        detail: "5 bước · liên kết Bảng giá NXB Q4 · Quote Agent đọc được",
      },
    },
  ];
}

function dmSeed(): Record<string, ChatMessage[]> {
  return {
    "dm:super": [
      { id: "s1", author: me, at: todayAt(8, 30), text: "Tóm tắt giúp anh đơn hàng chưa giao hôm qua." },
      {
        id: "s2",
        author: superAgent,
        at: todayAt(8, 30),
        text: "Hôm qua còn 7 đơn chưa giao: 5 đơn chờ GHN lấy hàng, 2 đơn thiếu sách ở Kho HCM.",
      },
    ],
  };
}

/** Agent conversation histories served by the demo `chat.history` handler. */
export function seedHistories(): Record<string, ChatMessage[]> {
  return { "room:ops-don-hang": roomSeed(), ...dmSeed() };
}

/** Human DM samples (no client RPC method for person-to-person messages yet). */
export function humanDmSeed(peerId: string): ChatMessage[] {
  if (peerId !== "mai") return [];
  return [
    {
      id: "d1",
      author: mai,
      at: todayAt(8, 41),
      text: "Anh xem giúp em kế hoạch Tết nha. Em nhờ Super Agent tính lại ngân sách quảng cáo.",
      thread: { id: "t-tet", count: 3, lastAt: todayAt(8, 55), lastBy: superAgent },
    },
    {
      id: "d2",
      author: me,
      at: todayAt(9, 2),
      text: "Ok, chiều nay anh duyệt. Đừng chạy ads trước 15/12 nhé.",
      seenBy: "Mai",
      edited: true,
    },
  ];
}

export interface DemoThread {
  id: string;
  title: string;
  replies: ChatMessage[];
}

export const DEMO_THREADS: Record<string, DemoThread> = {
  "t-tet": {
    id: "t-tet",
    title: "Kế hoạch Tết",
    replies: [
      { id: "r1", author: mai, at: todayAt(8, 44), text: "@Super Agent tính lại ngân sách, trần 30 triệu." },
      {
        id: "r2",
        author: superAgent,
        at: todayAt(8, 50),
        text: "",
        widget: {
          kind: "table",
          title: "Ngân sách · 30.000.000 ₫",
          rows: [
            { label: "Facebook Ads", value: "16.500.000" },
            { label: "Zalo OA broadcast", value: "6.000.000" },
            { label: "Shopee voucher", value: "7.500.000" },
          ],
          footer: "Theo ROAS Tết năm ngoái · bắt đầu 15/12",
        },
      },
      { id: "r3", author: mai, at: todayAt(8, 55), text: "Ok em gửi anh Duy duyệt." },
    ],
  },
};

/** Stock rows for the official Kho hàng demo mini-app panel. */
export const DEMO_STOCK = [
  { title: "Đắc Nhân Tâm", sku: "DNT-01", hcm: 120, hn: 640 },
  { title: "Nhà Giả Kim", sku: "NGK-02", hcm: 412, hn: 388 },
  { title: "Tuổi Trẻ Đáng Giá Bao Nhiêu", sku: "TTD-03", hcm: 95, hn: 210 },
];
export const DEMO_REORDER_POINT = 150;
