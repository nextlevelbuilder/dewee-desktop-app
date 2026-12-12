import { describe, expect, it } from "vitest";
import {
  type ActivityPage,
  distinctRows,
  formatAuditTime,
  parseActivityPage,
  parseOutcomeFilter,
  rowKeys,
  unreadSources,
} from "./activity";

const TRACE = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const row = (action: string, extra: Record<string, unknown> = {}) => ({
  at: "2026-12-12T09:16:02Z",
  actors: [{ kind: "user", id: "u_1", name: "Lan" }],
  action,
  target: { type: "chat", id: "agent:quote:main" },
  outcome: "succeeded",
  traceRef: TRACE,
  ...extra,
});

describe("activity rows", () => {
  it("reads a page, keeping only what the server sent and dropping rows it cannot show", () => {
    const page = parseActivityPage({
      rows: [
        row("email.send"),
        row("x", { at: "" }),
        { action: "y" },
        row("tool.call", { outcome: "exploded", actors: [], traceRef: null }),
      ],
      nextCursor: "eyJwIjoyfQ",
      unavailableSources: ["audit", 3],
    });
    expect(page.nextCursor).toBe("eyJwIjoyfQ");
    expect(page.unavailableSources).toEqual(["audit"]);
    expect(page.rows).toHaveLength(2);
    expect(page.rows[0]).toMatchObject({
      time: "2026-12-12T09:16:02Z",
      actor: { kind: "user", id: "u_1", name: "Lan" },
      action: "email.send",
      target: { type: "chat", id: "agent:quote:main" },
      outcome: "succeeded",
      traceRef: TRACE,
    });
    expect(page.rows[0]?.at?.toISOString()).toBe("2026-12-12T09:16:02.000Z");
    // An outcome this client does not know is unknown, never a success; no actor and no trace stay absent.
    expect(page.rows[1]).toEqual({
      time: "2026-12-12T09:16:02Z",
      at: new Date("2026-12-12T09:16:02Z"),
      action: "tool.call",
      target: { type: "chat", id: "agent:quote:main" },
      outcome: "unknown",
    });
  });

  it("reads an empty page as no activity and a page without rows, or with none usable, as unreadable", () => {
    expect(parseActivityPage({ rows: [] })).toEqual({ rows: [] });
    expect(() => parseActivityPage({})).toThrow();
    expect(() => parseActivityPage({ rows: [{ action: "a" }] })).toThrow();
  });

  it("keeps a row with an empty action or target type, which the server may send", () => {
    const [only] = parseActivityPage({ rows: [row("", { target: { type: "" } })] }).rows;
    expect(only).toMatchObject({ action: "", target: { type: "" }, outcome: "succeeded" });
    // A malformed row is still dropped, and a page of only those is unreadable, never empty.
    expect(() => parseActivityPage({ rows: [null, row("a", { action: 3 }), row("a", { target: "chat" })] })).toThrow();
  });

  it("keys each row by what the server sent, so rows added on top do not take another row's key", () => {
    const { rows } = parseActivityPage({ rows: [row("a"), row("a"), row("b")] });
    const before = rowKeys(rows);
    expect(new Set(before).size).toBe(3);
    const [c] = parseActivityPage({ rows: [row("c")] }).rows;
    const after = rowKeys([c as never, ...rows]);
    expect(after.slice(1)).toEqual(before);
  });

  it("keeps a time that is not a date as text", () => {
    const [only] = parseActivityPage({ rows: [row("a", { at: "soon" })] }).rows;
    expect(only?.time).toBe("soon");
    expect(only?.at).toBeUndefined();
  });

  it("drops a row a further page repeats, but never merges two alike rows of one page", () => {
    const [a, b, c] = parseActivityPage({ rows: [row("a"), row("b"), row("c")] }).rows as [never, never, never];
    const first: ActivityPage = { rows: [a, a, b] };
    const second: ActivityPage = { rows: [b, c], unavailableSources: ["runtime"] };
    expect(distinctRows([first, second]).map((r) => (r as { action: string }).action)).toEqual(["a", "a", "b", "c"]);
    expect(unreadSources([first, second, { rows: [], unavailableSources: ["runtime", "audit"] }])).toEqual(["runtime", "audit"]);
  });

  it("takes only a known outcome as a filter", () => {
    expect(parseOutcomeFilter("denied")).toBe("denied");
    expect(parseOutcomeFilter("unknown")).toBe("unknown");
    expect(parseOutcomeFilter("allowed")).toBe("all");
    expect(parseOutcomeFilter(null)).toBe("all");
  });

  it("shows seconds for today and a date for older entries", () => {
    const now = new Date(2026, 11, 2, 12, 0, 0);
    expect(formatAuditTime(new Date(2026, 11, 2, 9, 16, 2), "en", now)).toBe("09:16:02");
    expect(formatAuditTime(new Date(2026, 11, 1, 9, 16, 2), "en", now)).not.toContain("09:16");
  });
});
