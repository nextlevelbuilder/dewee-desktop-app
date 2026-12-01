import type { DemoThread } from "./demo-store";
import type { ChatMessage } from "./types";

/**
 * Sample message histories for the fictional bookstore workspace. Part of the demo-only
 * sample bundle: import it only from `demo-data.ts`, never from screens.
 */

export const DEMO_ME = { id: "demo-duy", name: "Duy" };

/** Today at hh:mm, local time. */
export function todayAt(h: number, m: number): number {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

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
        currency: "VND",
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
        sourceAppId: "kho",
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
        appId: "agentwiki",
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
