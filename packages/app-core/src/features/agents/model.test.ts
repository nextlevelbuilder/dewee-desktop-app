import { RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { demoHandlers } from "./demo";
import { formatMoney, parseAgentList, parseAgentProfile, parseSkills, readFailure, relativeTime } from "./model";
import { PayloadShapeError } from "./payload";
import { capStatus, monthName, parseQuota, parseUsageSummary, spendShares } from "./usage-model";

const rpc = (code: string, retryable?: boolean, retryAfterMs?: number) => new RpcError({ code, message: "", retryable, retryAfterMs });

describe("parseAgentList", () => {
  it("maps names, statuses and partner agents, dropping unidentifiable or duplicate entries", () => {
    const agents = parseAgentList({
      agents: [
        { id: "a", displayName: "Quote Agent", status: "running" },
        { agentId: "b", name: "Super Agent", status: "idle" },
        { key: "c", status: "weird" },
        { id: "d", displayName: "Dispatch Bot", partner: { name: "Giao Vận Nhanh" } },
        { id: "e", displayName: "Courier", partner: { org: "org_01HX9" } },
        { id: "a", displayName: "Duplicate" },
        { displayName: "No id" },
        "garbage",
        null,
      ],
    });
    expect(agents).toEqual([
      { id: "a", name: "Quote Agent", status: "working", partner: false, partnerOrg: undefined },
      { id: "b", name: "Super Agent", status: "idle", partner: false, partnerOrg: undefined },
      { id: "c", name: undefined, status: "unknown", partner: false, partnerOrg: undefined },
      { id: "d", name: "Dispatch Bot", status: "unknown", partner: true, partnerOrg: "Giao Vận Nhanh" },
      { id: "e", name: "Courier", status: "unknown", partner: true, partnerOrg: undefined },
    ]);
  });

  it("accepts a bare array or an empty list", () => {
    expect(parseAgentList([{ id: "x" }])).toHaveLength(1);
    expect(parseAgentList({ agents: [] })).toEqual([]);
  });

  it("throws a shape error for a payload it does not recognise instead of reporting no agents", () => {
    for (const raw of [{ data: "x" }, null, { agents: "x" }, "nope", undefined, { agents: [{ uuid: "u1", title: "Alpha" }] }]) {
      expect(() => parseAgentList(raw)).toThrow(PayloadShapeError);
    }
  });
});

describe("parseAgentProfile", () => {
  it("reads known fields, keeps rooms as strings, ignores unknown reply rules and never assumes a currency", () => {
    const p = parseAgentProfile(
      { identity: { name: "Code Agent", version: 3, rooms: ["web", 4, ""], replyRule: "sometimes", dailyBudget: 150000 } },
      "code",
    );
    expect(p).toEqual({
      id: "code",
      name: "Code Agent",
      description: undefined,
      owner: undefined,
      version: 3,
      model: undefined,
      replyRule: undefined,
      rooms: ["web"],
      dailyBudget: { amount: 150000, currency: undefined },
    });
  });

  it("keeps a missing name missing rather than showing the id", () => {
    expect(parseAgentProfile({ id: "code" }, "code")?.name).toBeUndefined();
  });

  it("keeps room display names and never shows a room id", () => {
    const p = parseAgentProfile({ id: "a", rooms: ["chung", { id: "room_01HX9" }, { id: "r2", name: "ops" }] }, "a");
    expect(p?.rooms).toEqual(["chung", "ops"]);
  });

  it("treats only a null payload as no such agent", () => {
    expect(parseAgentProfile(null, "a")).toBeNull();
  });

  it("throws a shape error for any record or value it cannot read", () => {
    for (const raw of ["x", [], {}, { description: "orphan" }, { agent: { id: "a", name: "Alpha" } }]) {
      expect(() => parseAgentProfile(raw, "a")).toThrow(PayloadShapeError);
    }
  });
});

describe("parseSkills", () => {
  it("accepts strings and objects, keeps the enabled flag and drops duplicate names", () => {
    expect(parseSkills({ skills: ["a", { name: "b", enabled: false }, { nope: 1 }, "", "a", { name: "b" }] })).toEqual([
      { key: "n:a", name: "a", enabled: true },
      { key: "n:b", name: "b", enabled: false },
    ]);
  });

  it("never uses a skill id as its name", () => {
    expect(parseSkills({ skills: [{ id: "sk_01HX9" }] })).toEqual([{ key: "i:sk_01HX9", name: undefined, enabled: true }]);
  });

  it("throws a shape error for an unrecognised payload or a list with no readable skill", () => {
    expect(() => parseSkills({ skills: "x" })).toThrow(PayloadShapeError);
    expect(() => parseSkills({ skills: [{ foo: 1 }] })).toThrow(PayloadShapeError);
  });
});

describe("usage and quota", () => {
  it("maps the summary, ignoring invalid breakdown lines and the viewer's time zone", () => {
    const s = parseUsageSummary({
      periodStart: "2026-11-01T00:00:00+07:00",
      totalCost: 512000,
      byAgent: [
        { id: "q", name: "Quote Agent", cost: 182000, kind: "agent" },
        { id: "neg", amount: -1 },
        { label: "no id", amount: 5 },
        { id: "q", amount: 1000 },
        { id: "z", amount: 7 },
      ],
    });
    expect(s.currency).toBeUndefined();
    expect(s.period).toEqual({ year: 2026, month: 11 });
    expect(s.spent).toBe(512000);
    expect(s.cap).toBeUndefined();
    expect(s.breakdown).toEqual([
      { id: "q", label: "Quote Agent", kind: "agent", amount: 183000 },
      { id: "z", label: undefined, kind: "other", amount: 7 },
    ]);
    expect(monthName({ year: 2026, month: 11 }, "en")).toBe("November");
    expect(monthName({ year: 2026, month: 11 }, "vi")).toMatch(/11/);
  });

  it("separates an unreported breakdown from an empty one", () => {
    expect(parseUsageSummary({ spent: 0 }).breakdown).toBeUndefined();
    expect(parseUsageSummary({ spent: 0, breakdown: [] }).breakdown).toEqual([]);
    expect(parseUsageSummary({ spent: 5, breakdown: [] }).breakdown).toBeUndefined();
  });

  it("throws a shape error for an unrecognised summary or quota payload", () => {
    for (const raw of [
      { data: "x" },
      null,
      [],
      "x",
      { spent: 1, breakdown: "x" },
      { spent: 5, breakdown: [{ consumer: "q", total: 5 }] },
    ]) {
      expect(() => parseUsageSummary(raw)).toThrow(PayloadShapeError);
    }
    for (const raw of [{ data: "x" }, null, []]) {
      expect(() => parseQuota(raw)).toThrow(PayloadShapeError);
    }
  });

  it("maps quota limits and rejects unknown limit behaviour", () => {
    expect(parseQuota({ monthlyCap: 1000000, perAgentDaily: 200000, atLimit: "explode" })).toEqual({
      currency: undefined,
      monthlyCap: 1000000,
      perAgentDaily: 200000,
      atLimit: undefined,
    });
  });

  it("computes whole-percent shares of total spend", () => {
    const shares = spendShares([
      { id: "a", label: "A", kind: "agent", amount: 182000 },
      { id: "b", label: "B", kind: "agent", amount: 214000 },
      { id: "c", label: "C", kind: "agent", amount: 96000 },
      { id: "d", label: "D", kind: "devbox", amount: 20000 },
    ]).map((l) => l.share);
    expect(shares).toEqual([36, 42, 19, 4]);
    expect(spendShares([{ id: "z", label: "Z", kind: "other", amount: 0 }])[0]?.share).toBe(0);
  });

  it("reports cap status at 80% and 100%", () => {
    expect(capStatus(512000, 1000000)).toBe("under");
    expect(capStatus(800000, 1000000)).toBe("near");
    expect(capStatus(1000000, 1000000)).toBe("reached");
    expect(capStatus(10, 0)).toBeUndefined();
    expect(capStatus(undefined, 10)).toBeUndefined();
  });

  it("formats VND with Vietnamese grouping, and shows no symbol for an unknown currency", () => {
    expect(formatMoney(512000, "VND", "en")).toBe("512.000 ₫");
    expect(formatMoney(5, "USD", "en")).toBe("$5.00");
    expect(formatMoney(512000, undefined, "en")).not.toMatch(/₫|\$/);
  });
});

describe("relativeTime", () => {
  it("picks a readable unit", () => {
    expect(relativeTime(10, "en")).toBe("10 minutes ago");
    expect(relativeTime(26 * 60, "en")).toBe("yesterday");
    expect(relativeTime(7 * 24 * 60, "en")).toBe("last week");
  });
});

describe("readFailure", () => {
  const live = (err: unknown) => readFailure(err, "connected");

  it("explains every shared kind, plus a reply this client cannot read", () => {
    expect(live(rpc("UNAUTHENTICATED"))).toEqual({ kind: "signed-out", retryable: false });
    expect(live(rpc("PERMISSION_DENIED"))).toEqual({ kind: "denied", retryable: false });
    expect(live(rpc("TENANT_ACCESS_REVOKED"))).toEqual({ kind: "not-member", retryable: false });
    expect(live(rpc("NOT_FOUND"))).toEqual({ kind: "not-found", retryable: false });
    expect(live(rpc("NOT_IMPLEMENTED"))).toEqual({ kind: "unsupported", retryable: false });
    expect(live(rpc("INVALID_REQUEST"))).toEqual({ kind: "invalid", retryable: false });
    expect(live(rpc("RATE_LIMITED", true, 2000))).toEqual({ kind: "rate-limited", retryable: true, retryAfterMs: 2000 });
    expect(live(rpc("UNAVAILABLE", true))).toEqual({ kind: "unavailable", retryable: true });
    expect(live(rpc("INTERNAL"))).toEqual({ kind: "unknown", retryable: false });
    expect(live(new PayloadShapeError("agents.list"))).toEqual({ kind: "unreadable", retryable: false });
  });

  it("follows the Gateway where the old lane mapping disagreed", () => {
    // The Gateway's real denial code used to fall through to a generic error.
    expect(live(rpc("UNAUTHORIZED"))).toEqual({ kind: "denied", retryable: false });
    // Not a Gateway code, so no longer read as a denial.
    expect(live(rpc("FORBIDDEN"))).toEqual({ kind: "unknown", retryable: false });
    // An unknown method is unsupported, not unavailable.
    expect(live(rpc("METHOD_NOT_FOUND"))).toEqual({ kind: "unsupported", retryable: false });
    // An unflagged UNAVAILABLE is unavailable and worth reading again.
    expect(live(rpc("UNAVAILABLE"))).toEqual({ kind: "unavailable", retryable: true });
    // An explicit "retrying will not help" still wins, as sent by the demo fixture transport.
    expect(live(rpc("UNAVAILABLE", false))).toEqual({ kind: "unavailable", retryable: false });
  });

  it("reads an ambiguous denial on a signed-out transport as signed out", () => {
    expect(readFailure(rpc("UNAUTHORIZED"), "signed-out").kind).toBe("signed-out");
    expect(readFailure(rpc("TENANT_ACCESS_REVOKED"), "signed-out").kind).toBe("signed-out");
    expect(readFailure(rpc("PERMISSION_DENIED"), "signed-out").kind).toBe("denied");
  });

  it("retries a read only when it can help", () => {
    // No server answer at all: asking again is harmless for a read.
    expect(live(new TypeError("Failed to fetch"))).toEqual({ kind: "unknown", retryable: true, noAnswer: true });
    // A server answer with no known meaning is retried only when the server says so, and it did answer.
    expect(live(rpc("INTERNAL", true))).toEqual({ kind: "unknown", retryable: true });
    expect(live(rpc("CHALLENGE_REQUIRED", true)).retryable).toBe(false);
    // A server wait is kept only when retrying is offered at all.
    expect(live(rpc("PERMISSION_DENIED", false, 5000))).toEqual({ kind: "denied", retryable: false });
  });
});

describe("demo fixtures", () => {
  const call = async (method: keyof typeof demoHandlers, params?: unknown) => demoHandlers[method]?.(params, () => {});

  it("map cleanly through the same parsers as live data", async () => {
    const agents = parseAgentList(await call("agents.list"));
    expect(agents.map((a) => a.id)).toEqual(["quote", "super", "code", "dispatch"]);
    expect(agents[3]?.partnerOrg).toBe("Giao Vận Nhanh");
    const profile = parseAgentProfile(await call("agent.identity.get", { agentId: "quote" }), "quote");
    expect(profile?.replyRule).toBe("mentioned");
    expect(profile?.dailyBudget).toEqual({ amount: 200000, currency: "VND" });
    expect(parseSkills(await call("skills.list")).find((s) => s.name === "deploy-preview")?.enabled).toBe(false);
    const usage = parseUsageSummary(await call("usage.summary", { period: "this-month" }));
    expect(usage.currency).toBe("VND");
    expect(usage.breakdown?.reduce((s, l) => s + l.amount, 0)).toBe(usage.spent);
    expect(parseQuota(await call("quota.usage")).atLimit).toBe("pause-agents");
  });
});
