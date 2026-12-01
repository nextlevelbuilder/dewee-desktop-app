import { describe, expect, it } from "vitest";
import { demoHandlers } from "./demo";
import { parseAgentList, parseAgentProfile, parseSkills } from "./model";

/** How the agent mappers read the current Gateway agent contract. */
describe("agent status follows the running flag", () => {
  it("treats status active as enabled only, and reads activity from isRunning", () => {
    const agents = parseAgentList([
      { id: "a", status: "active", isRunning: true },
      { id: "b", status: "active", isRunning: false },
      { id: "c", status: "active" },
      { id: "d", status: "enabled" },
      { id: "e", status: "running" },
      { id: "f", status: "idle" },
      { id: "g", status: "working", isRunning: false },
    ]);
    expect(agents.map((a) => [a.id, a.status])).toEqual([
      ["a", "working"],
      ["b", "idle"],
      ["c", "unknown"],
      ["d", "unknown"],
      ["e", "working"],
      ["f", "idle"],
      ["g", "idle"],
    ]);
  });
});

describe("partner detection", () => {
  it("accepts a top-level partner organisation field without ever showing it", () => {
    const [byOrgId, byOrgIdAlt, byName, workspace] = parseAgentList([
      { id: "p1", displayName: "Courier", partnerOrg: "org_1" },
      { id: "p2", displayName: "Courier 2", partnerOrgId: "org_2" },
      { id: "p3", displayName: "Courier 3", partnerOrgName: "Giao Vận Nhanh" },
      { id: "w", displayName: "Quote Agent" },
    ]);
    expect(byOrgId).toMatchObject({ partner: true, partnerOrg: undefined });
    expect(byOrgIdAlt).toMatchObject({ partner: true, partnerOrg: undefined });
    expect(byName).toMatchObject({ partner: true, partnerOrg: "Giao Vận Nhanh" });
    expect(workspace).toMatchObject({ partner: false, partnerOrg: undefined });
  });
});

describe("demo fixtures mirror the contract", () => {
  const call = async (method: keyof typeof demoHandlers, params?: unknown) => demoHandlers[method]?.(params, () => {});

  it("send enabled agents as active with a separate running flag", async () => {
    const agents = parseAgentList(await call("agents.list"));
    expect(agents.map((a) => [a.id, a.status])).toEqual([
      ["quote", "working"],
      ["super", "idle"],
      ["code", "idle"],
      ["dispatch", "idle"],
    ]);
  });

  it("answer an unknown agent with a minimal record, as the Gateway does", async () => {
    expect(await call("agent.identity.get", { agentId: "ghost" })).toEqual({ agentId: "ghost" });
    expect(parseAgentProfile(await call("agent.identity.get", { agentId: "ghost" }), "ghost")?.name).toBeUndefined();
  });

  it("return workspace skills whatever agent is asked about", async () => {
    const all = parseSkills(await call("skills.list"));
    expect(parseSkills(await call("skills.list", { agentId: "code" }))).toEqual(all);
    expect(all.length).toBeGreaterThan(3);
  });
});
