import { RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { demoHandlers } from "./demo";
import { classifyError, formatMoney, parseAgentList, parseAgentProfile, parseSkills, relativeTime } from "./model";
import { capStatus, monthName, parseQuota, parseUsageSummary, spendShares } from "./usage-model";

describe("parseAgentList", () => {
  it("maps names, statuses and partner agents, dropping unidentifiable or duplicate entries", () => {
    const agents = parseAgentList({
      agents: [
        { id: "a", displayName: "Quote Agent", status: "running" },
        { agentId: "b", name: "Super Agent", status: "idle" },
        { key: "c", status: "weird" },
        { id: "d", displayName: "Dispatch Bot", partner: { org: "Giao Vận Nhanh" } },
        { id: "a", displayName: "Duplicate" },
        { displayName: "No id" },
        "garbage",
        null,
      ],
    });
    expect(agents).toEqual([
      { id: "a", name: "Quote Agent", status: "working", partnerOrg: undefined },
      { id: "b", name: "Super Agent", status: "idle", partnerOrg: undefined },
      { id: "c", name: "c", status: "unknown", partnerOrg: undefined },
      { id: "d", name: "Dispatch Bot", status: "unknown", partnerOrg: "Giao Vận Nhanh" },
    ]);
  });

  it("accepts a bare array and returns nothing for non-list payloads", () => {
    expect(parseAgentList([{ id: "x" }])).toHaveLength(1);
    expect(parseAgentList("nope")).toEqual([]);
    expect(parseAgentList(undefined)).toEqual([]);
  });
});

describe("parseAgentProfile", () => {
  it("reads known fields, keeps rooms as strings and ignores unknown reply rules", () => {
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
      dailyBudget: { amount: 150000, currency: "VND" },
    });
  });

  it("returns null for a payload that is not an object", () => {
    expect(parseAgentProfile("x", "a")).toBeNull();
  });
});

describe("parseSkills", () => {
  it("accepts strings and objects and keeps the enabled flag", () => {
    expect(parseSkills({ skills: ["a", { name: "b", enabled: false }, { nope: 1 }, ""] })).toEqual([
      { name: "a", enabled: true },
      { name: "b", enabled: false },
    ]);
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
      ],
    });
    expect(s.currency).toBe("VND");
    expect(s.period).toEqual({ year: 2026, month: 11 });
    expect(s.spent).toBe(512000);
    expect(s.cap).toBeUndefined();
    expect(s.breakdown).toEqual([{ id: "q", label: "Quote Agent", kind: "agent", amount: 182000 }]);
    expect(monthName({ year: 2026, month: 11 }, "en")).toBe("November");
    expect(monthName({ year: 2026, month: 11 }, "vi")).toMatch(/11/);
  });

  it("maps quota limits and rejects unknown limit behaviour", () => {
    expect(parseQuota({ monthlyCap: 1000000, perAgentDaily: 200000, atLimit: "explode" })).toEqual({
      currency: "VND",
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

  it("formats VND with Vietnamese grouping in any UI language", () => {
    expect(formatMoney(512000, "VND", "en")).toBe("512.000 ₫");
    expect(formatMoney(5, "USD", "en")).toBe("$5.00");
  });
});

describe("relativeTime", () => {
  it("picks a readable unit", () => {
    expect(relativeTime(10, "en")).toBe("10 minutes ago");
    expect(relativeTime(26 * 60, "en")).toBe("yesterday");
    expect(relativeTime(7 * 24 * 60, "en")).toBe("last week");
  });
});

describe("classifyError", () => {
  it("separates sign-in, missing, unavailable and retryable failures", () => {
    expect(classifyError(new RpcError({ code: "UNAUTHENTICATED", message: "" }))).toBe("signed-out");
    expect(classifyError(new RpcError({ code: "NOT_FOUND", message: "" }))).toBe("not-found");
    expect(classifyError(new RpcError({ code: "UNAVAILABLE", message: "" }))).toBe("unavailable");
    expect(classifyError(new Error("boom"))).toBe("error");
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
    expect(parseSkills(await call("skills.list", { agentId: "code" })).map((s) => s.name)).toEqual(["repo-read", "test-runner"]);
    const usage = parseUsageSummary(await call("usage.summary", { period: "this-month" }));
    expect(usage.breakdown.reduce((s, l) => s + l.amount, 0)).toBe(usage.spent);
    expect(parseQuota(await call("quota.usage")).atLimit).toBe("pause-agents");
  });

  it("refuses unknown agents with NOT_FOUND", async () => {
    await expect(Promise.resolve().then(() => call("agent.identity.get", { agentId: "ghost" }))).rejects.toThrow(RpcError);
  });
});
