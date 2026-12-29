import { describe, expect, it } from "vitest";
import { agentCreateBody, agentToolsBody, isAgentRef, serverKnowsAgentsScope } from "./agent-change-routes";

describe("agent change bodies", () => {
  it("are built again from the known fields, and refused with any other", () => {
    const create = { name: "Ledger", emoji: "", budget_monthly_cents: 0, validate_only: true };
    expect(agentCreateBody(create)).toEqual(create);
    const change = { deny_add: ["group:web"], expected_version: "v1", approval_id: "case-1" };
    expect(agentToolsBody(change)).toEqual(change);
    expect(agentToolsBody({ validate_only: true })).toEqual({ validate_only: true });
    for (const bad of [
      null,
      {},
      { name: " " },
      { name: "a".repeat(101) },
      { name: "Ledger", provider: "other" },
      { name: "Ledger", budget_monthly_cents: 1.5 },
      { name: "Ledger", approval_id: "" },
    ])
      expect(agentCreateBody(bad), JSON.stringify(bad)).toBeNull();
    for (const bad of [
      null,
      { profile: "full" },
      { deny_add: "group:web" },
      { deny_add: ["a b"] },
      { allow_add: Array(65).fill("x") },
      { validate_only: "yes" },
    ])
      expect(agentToolsBody(bad), JSON.stringify(bad)).toBeNull();
  });

  it("name an agent by key or UUID only", () => {
    expect(isAgentRef("helper")).toBe(true);
    expect(isAgentRef("00000000-0000-4000-8000-0000000000B1")).toBe(true);
    for (const bad of ["", "../agents", "a/b", "Helper", 1]) expect(isAgentRef(bad)).toBe(false);
  });

  it("ask for the scope only of a server new enough to know it", () => {
    expect(serverKnowsAgentsScope({ supports: { setup_actions: false } })).toBe(true);
    for (const meta of [{}, { supports: {} }, null]) expect(serverKnowsAgentsScope(meta)).toBe(false);
  });
});
