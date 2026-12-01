import type { ClientMethod, FixtureHandler } from "@dewee/core";
import type { Member } from "./members";
import type { PartnerWorkspace, ShareStatus } from "./partners";

/**
 * Demo fixtures for the Computer Use, sharing and member screens. Fictional, generic
 * business samples; rendered only in a demo runtime next to a DEMO DATA marker.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {
  "browser.device.list": () => ({
    devices: [
      {
        id: "demo-dev-mac",
        name: "Duy’s MacBook",
        os: "macos",
        osLabel: "macOS 15",
        online: true,
        brokerVersion: "0.3",
        permissions: ["screen", "accessibility"],
        capabilities: { desktopControl: true },
        activeGrants: 1,
      },
      {
        id: "demo-dev-win",
        name: "Máy kho Thủ Đức",
        os: "windows",
        osLabel: "Windows 11",
        online: false,
        lastSeenAt: new Date(Date.now() - 2 * HOUR).toISOString(),
        permissions: [],
        capabilities: { desktopControl: true },
        activeGrants: 0,
      },
      {
        id: "demo-dev-linux",
        name: "Laptop kế toán",
        os: "linux",
        osLabel: "Ubuntu 24.04 GNOME",
        online: true,
        permissions: [],
        capabilities: { desktopControl: false },
        activeGrants: 0,
      },
    ],
  }),
};

/** UI-only sample: no member RPC is allowlisted yet. */
export function demoMembers(now = Date.now()): Member[] {
  return [
    { id: "demo-duy", name: "Duy", email: "duy@nhasachmay.example", role: "owner", status: "active" },
    { id: "demo-an", name: "Nguyễn Văn An", email: "an@nhasachmay.example", role: "admin", status: "active" },
    { id: "demo-binh", name: "Trần Thị Bình", email: "binh@nhasachmay.example", role: "member", status: "active" },
    { id: "demo-cuong", email: "cuong@nhasachmay.example", role: "member", status: "pending", invitedAt: new Date(now - 2 * DAY) },
    {
      id: "demo-dung",
      name: "Lê Văn Dũng",
      email: "dung@nhasachmay.example",
      role: "member",
      status: "removed",
      removedAt: new Date(now - 7 * DAY),
    },
  ];
}

export const DEMO_AGENT_COUNT = 3;

export const DEMO_PARTNERS: PartnerWorkspace[] = [
  { handle: "giaonhanmau", name: "Giao Nhận Mẫu", hosting: "Dewee Cloud", verifiedDomain: "giaonhanmau.example" },
];

export interface SharedMessage {
  id: string;
  author: string;
  org: string;
  partner: boolean;
  agent: boolean;
  at: Date;
  text?: string;
  /** Mention inside `text` to highlight. */
  mention?: string;
  status?: { title: string; body: string };
}

export interface SharedRoomSample {
  name: string;
  ownerOrg: string;
  partner: PartnerWorkspace;
  status: ShareStatus;
  retentionYears: number;
  filesToPartner: "blocked" | "allowed";
  partnerMiniApps: string[];
  approvalPolicy: "every" | "task" | "risk";
  messages: SharedMessage[];
}

function today(h: number, m: number): Date {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d;
}

export function demoSharedRoom(): SharedRoomSample {
  const partner = DEMO_PARTNERS[0]!;
  return {
    name: "giao-nhận-chung",
    ownerOrg: "Nhà Sách Mây",
    partner,
    status: "active",
    retentionYears: 2,
    filesToPartner: "blocked",
    partnerMiniApps: ["AgentWiki"],
    approvalPolicy: "risk",
    messages: [
      {
        id: "m1",
        author: "Nguyễn Văn An",
        org: "NSM",
        partner: false,
        agent: false,
        at: today(10, 20),
        text: "Đơn 500 cuốn giao đến kho Thủ Đức trước 10/12 được không anh?",
      },
      {
        id: "m2",
        author: "Phạm Quốc Huy",
        org: "GNM",
        partner: true,
        agent: false,
        at: today(10, 24),
        text: "Được chị. @Dispatch Bot tạo lịch lấy hàng 08/12.",
        mention: "@Dispatch Bot",
      },
      {
        id: "m3",
        author: "Dispatch Bot",
        org: "GNM",
        partner: true,
        agent: true,
        at: today(10, 24),
        status: { title: "Đã lên lịch lấy hàng", body: "08/12 · 8:00–11:00 · Kho nhà xuất bản → Kho Thủ Đức · GNM-55210" },
      },
    ],
  };
}
