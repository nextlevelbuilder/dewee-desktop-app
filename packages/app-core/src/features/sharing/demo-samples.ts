import type { Member } from "./members";
import type { PartnerWorkspace, SharedRoomSample } from "./partners";

/**
 * UI-only samples for the sharing and member screens: no allowlisted method backs
 * them yet. Imported only through `samples.ts` behind a build-time condition, so
 * stable bundles never contain these strings.
 */
const DAY = 24 * 3_600_000;

/** Signed-in demo principal, matching `createDemoParts`. */
export const DEMO_ACTOR_ID = "demo-duy";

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

function today(h: number, m: number): Date {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d;
}

export function demoSharedRoom(): SharedRoomSample {
  const partner = DEMO_PARTNERS[0]!;
  return {
    id: "demo-room-giao-nhan",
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
