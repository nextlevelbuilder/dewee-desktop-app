import { describe, expect, it } from "vitest";
import { type AuditRow, countByResult, filterAudit, fold, formatAuditTime, parseResultFilter } from "./filter";

const row = (id: string, result: AuditRow["result"], extra: Partial<AuditRow> = {}): AuditRow => ({
  id,
  at: new Date(2026, 11, 2, 9, 16, 2),
  actor: "Quote Agent",
  action: "email.send",
  target: "supplier",
  result,
  trace: `tr_${id}`,
  ...extra,
});

const rows = [
  row("a", "allowed"),
  row("b", "blocked", { actor: "AgentWiki", target: "# kho-hcm" }),
  row("c", "unknown", { target: "Nhà Sách Mây page" }),
  row("d", "cancelled"),
];

describe("audit filter", () => {
  it("filters by result", () => {
    expect(filterAudit(rows, "blocked", "").map((r) => r.id)).toEqual(["b"]);
    expect(filterAudit(rows, "all", "")).toHaveLength(4);
  });

  it("searches actor, target and trace ignoring case and diacritics", () => {
    expect(filterAudit(rows, "all", "KHO-HCM").map((r) => r.id)).toEqual(["b"]);
    expect(filterAudit(rows, "all", "nha sach").map((r) => r.id)).toEqual(["c"]);
    expect(filterAudit(rows, "all", "tr_d").map((r) => r.id)).toEqual(["d"]);
    expect(filterAudit(rows, "allowed", "agentwiki")).toEqual([]);
  });

  it("folds Vietnamese text", () => {
    expect(fold("Đơn hàng Tết")).toBe("don hang tet");
  });

  it("counts each result and rejects unknown filters", () => {
    expect(countByResult(rows)).toEqual({ all: 4, allowed: 1, blocked: 1, cancelled: 1, unknown: 1 });
    expect(parseResultFilter("blocked")).toBe("blocked");
    expect(parseResultFilter("everything")).toBe("all");
    expect(parseResultFilter(null)).toBe("all");
  });

  it("shows seconds for today and a date for older entries", () => {
    const now = new Date(2026, 11, 2, 12, 0, 0);
    expect(formatAuditTime(new Date(2026, 11, 2, 9, 16, 2), "en", now)).toBe("09:16:02");
    expect(formatAuditTime(new Date(2026, 11, 1, 9, 16, 2), "en", now)).not.toContain("09:16");
  });
});
