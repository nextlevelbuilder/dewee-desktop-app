import type { ActivityRow } from "./activity";

/**
 * DEMO DATA: sample activity rows in the shape the server's activity read takes, rendered only in
 * a demo runtime and loaded only by demo builds. They are created on demand so the "today" times
 * stay current. A real server's rows come from `activity.list`.
 */
export function demoActivityRows(now: Date = new Date()): ActivityRow[] {
  const at = (h: number, m: number, s: number, daysAgo = 0) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m, s);
    return { time: d.toISOString(), at: d };
  };
  return [
    {
      ...at(9, 16, 2),
      actor: { kind: "agent", name: "Quote Agent" },
      action: "email.send",
      target: { type: "supplier", id: "sach-binh-minh" },
      outcome: "succeeded",
      traceRef: "8f2a41c0-5d3e-4b7a-9c21-0e6f4a8b2d13",
    },
    {
      ...at(9, 12, 40),
      actor: { kind: "app", name: "Kho hàng" },
      action: "stock.read",
      target: { type: "warehouse", id: "kho-hcm" },
      outcome: "succeeded",
      traceRef: "8f2a41c0-5d3e-4b7a-9c21-0e6f4a8b2d13",
    },
    {
      ...at(8, 44, 10),
      actor: { kind: "agent", name: "AgentWiki" },
      action: "room.read.denied",
      target: { type: "room", id: "kho-hcm" },
      outcome: "denied",
      traceRef: "7d31a2f9-0c4b-4e8d-a1f2-3b5c6d7e8f90",
    },
    {
      ...at(8, 3, 11),
      actor: { kind: "user", name: "Lan" },
      action: "member.invite",
      target: { type: "member" },
      outcome: "succeeded",
    },
    {
      ...at(16, 20, 5, 1),
      actor: { kind: "agent", name: "Code Agent" },
      action: "git.push.failed",
      target: { type: "repository", id: "web-nhasach" },
      outcome: "failed",
      traceRef: "5b10c7aa-2e3f-4a5b-8c6d-7e8f9a0b1c2d",
    },
    {
      ...at(15, 2, 47, 1),
      actor: { kind: "agent", name: "Super Agent" },
      action: "desktop.click",
      target: { type: "app", id: "excel" },
      outcome: "unknown",
      traceRef: "6aa9d113-4b5c-4d6e-9f70-8a9b0c1d2e3f",
    },
  ];
}

/** Sample retention note; the server does not report audit retention to this client. */
export const DEMO_RETENTION = { en: "Sample retention: kept 1 year.", vi: "Thời hạn lưu mẫu: 1 năm." };
