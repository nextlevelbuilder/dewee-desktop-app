import type { WidgetData } from "../../features/conversation/types";

/** Catalog samples: each built-in widget rendered from typed JSON, as an agent would send it. */

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function weekDays(today: Date): string[] {
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const x = new Date(monday);
    x.setDate(monday.getDate() + i);
    return isoDay(x);
  });
}

export function catalogSamples(today = new Date()): WidgetData[] {
  return [
    {
      kind: "table",
      title: "Tồn kho",
      rows: [
        { label: "Đắc Nhân Tâm", value: "120" },
        { label: "Nhà Giả Kim", value: "412" },
      ],
    },
    { kind: "columns", title: "Doanh thu 7 ngày", values: [40, 55, 48, 70, 62, 88, 76] },
    { kind: "form", title: "Thông tin giao hàng", fields: [{ label: "Người nhận", value: "Kho HCM" }] },
    {
      kind: "checklist",
      title: "Chuẩn bị Tết",
      items: [
        { label: "Đặt hàng NXB", done: true },
        { label: "Lịch GHN", done: true },
        { label: "Banner Shopee", done: false },
      ],
    },
    { kind: "calendar", title: "Tuần này", days: weekDays(today), today: isoDay(today) },
    {
      kind: "board",
      title: "Bảng việc",
      columns: [
        { title: "Cần làm", cards: ["Banner"] },
        { title: "Đang làm", cards: ["Báo giá"] },
        { title: "Xong", cards: ["Kiểm kho"] },
      ],
    },
    { kind: "file", name: "bao-gia-T142.pdf", pages: 2, bytes: 184 * 1024, scan: "clean" },
    { kind: "metric", title: "Đã nhận tuần này", value: 12, delta: 4 },
    {
      kind: "status",
      title: "Kết nối",
      items: [
        { label: "Shopee", ok: true, detail: "đã kết nối" },
        { label: "Zalo OA", ok: false, detail: "token hết hạn" },
      ],
    },
  ];
}

/** Snapshot time used by the "snapshot vs live" example: today at 09:20. */
export function catalogSnapshotAt(today = new Date()): number {
  const d = new Date(today);
  d.setHours(9, 20, 0, 0);
  return d.getTime();
}
