import type { AuditRow } from "./filter";

/**
 * DEMO DATA: no client RPC method reads the audit log yet, so these sample
 * records render only in a demo runtime. They are created on demand so the
 * "today" times stay current.
 */
export function demoAuditRows(now: Date = new Date()): AuditRow[] {
  const at = (h: number, m: number, s: number, daysAgo = 0) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m, s);
  return [
    {
      id: "e1",
      at: at(9, 16, 2),
      actor: "Quote Agent",
      onBehalfOf: "you",
      action: "email.send",
      target: "Sách Bình Minh (supplier)",
      result: "allowed",
      detail: "approvedByYou",
      trace: "tr_8f2a41c0",
    },
    {
      id: "e2",
      at: at(9, 12, 40),
      actor: "Kho hàng mini-app",
      onBehalfOf: "Quote Agent",
      action: "stock.read",
      target: "Kho HCM",
      result: "allowed",
      trace: "tr_8f2a41c0",
    },
    {
      id: "e3",
      at: at(8, 44, 10),
      actor: "AgentWiki (community)",
      action: "room.read",
      target: "# kho-hcm",
      result: "blocked",
      detail: "outsideGrant",
      trace: "tr_7d31a2f9",
    },
    {
      id: "e4",
      at: at(8, 3, 11),
      actor: "Super Agent",
      onBehalfOf: "you",
      action: "facebook.post",
      target: "Nhà Sách Mây page",
      result: "blocked",
      detail: "deniedByYou",
      trace: "tr_77c0b5e4",
    },
    {
      id: "e5",
      at: at(16, 20, 5, 1),
      actor: "Code Agent",
      onBehalfOf: "you",
      action: "git.push",
      target: "web-nhasach",
      result: "cancelled",
      detail: "stoppedByYou",
      trace: "tr_5b10c7aa",
    },
    {
      id: "e6",
      at: at(15, 2, 47, 1),
      actor: "Super Agent · office laptop",
      action: "desktop.click",
      target: "Excel",
      result: "unknown",
      detail: "rechecked",
      trace: "tr_6aa9d113",
    },
  ];
}

/** Sample retention note; the server does not report audit retention to this client yet. */
export const DEMO_RETENTION = { en: "Sample retention: kept 1 year.", vi: "Thời hạn lưu mẫu: 1 năm." };
