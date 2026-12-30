import { describe, expect, it } from "vitest";
import { computerPolicyChange, parseComputerPolicy } from "./computer-policy";
import { parseCapabilityRead, resolveFeature, takesWorkspaceControls } from "./server-capabilities";

const AGENT = "0190a0d2-0000-7000-8000-000000000001";
const reply = (extra: Record<string, unknown> = {}) => ({
  preset: "adaptive",
  overrides: { input: "ask" },
  capabilities: {
    screen: "allow",
    input: "ask",
    clipboard_read: "ask",
    clipboard_write: "allow",
    files_read: "allow",
    files_write: "ask",
  },
  rules: [{ id: "r1", effect: "deny", agent_id: AGENT, resource: "app:com.apple.mail" }],
  agents: [{ id: AGENT, name: "Kế toán" }],
  configured: true,
  unreadable: false,
  contract_version: "2026-12-29",
  ...extra,
});

describe("parseComputerPolicy", () => {
  it("reads the policy, its rules and the agents they name", () => {
    expect(parseComputerPolicy(reply({ changed: false }))).toMatchObject({
      preset: "adaptive",
      overrides: { input: "ask" },
      rules: [{ id: "r1", effect: "deny", agent_id: AGENT, resource: "app:com.apple.mail" }],
      agents: [{ id: AGENT, name: "Kế toán" }],
      changed: false,
    });
  });

  it("refuses an answer it cannot read in full", () => {
    const { screen: _, ...fiveCapabilities } = reply().capabilities;
    for (const raw of [
      null,
      reply({ preset: "lenient" }),
      reply({ capabilities: fiveCapabilities }),
      reply({ capabilities: { ...reply().capabilities, camera: "allow" } }),
      reply({ rules: [{ id: "r1", effect: "allow" }] }),
      // A condition this client does not know would make the rule read wider than it is.
      reply({ rules: [{ id: "r1", effect: "deny", hours: "9-17" }] }),
      reply({ rules: undefined }),
      reply({ agents: undefined }),
    ]) {
      expect(parseComputerPolicy(raw)).toBeNull();
    }
  });
});

describe("computerPolicyChange", () => {
  it("builds the change again from the known fields", () => {
    const change = {
      preset: "strict",
      capabilities: { input: "default", files_write: "deny" },
      add_rules: [{ effect: "ask", risk: "high" }],
      remove_rules: ["r1"],
    };
    expect(computerPolicyChange(change)).toEqual(change);
  });

  it("refuses an empty change, unknown fields and rules that would grant more", () => {
    for (const raw of [
      {},
      null,
      { preset: "off" },
      { actor_user_id: "someone", preset: "strict" },
      { capabilities: { screen: "sometimes" } },
      { add_rules: [{ effect: "allow" }] },
      { add_rules: [{ effect: "deny", id: "chosen" }] },
      { remove_rules: [""] },
    ]) {
      expect(computerPolicyChange(raw)).toBeNull();
    }
  });
});

describe("the computer_policy capability", () => {
  const read = (computer_policy?: unknown, features: Record<string, unknown> = {}) =>
    parseCapabilityRead({ features, ...(computer_policy === undefined ? {} : { computer_policy }) }) ?? {};

  it("is read beside features and takes the workspace controls scope", () => {
    const on = read({ state: "on" });
    expect(resolveFeature("computer-policy", on)).toEqual({ availability: "live" });
    expect(takesWorkspaceControls(on)).toBe(true);
    const unscoped = read({ state: "scope_required" });
    expect(resolveFeature("computer-policy", unscoped)).toEqual({ availability: "gated", reason: "scope-required" });
    expect(takesWorkspaceControls(unscoped)).toBe(true);
  });

  it("tells a member they may not, and asks no scope of them", () => {
    const member = read({ state: "forbidden" });
    expect(resolveFeature("computer-policy", member)).toEqual({ availability: "gated", reason: "forbidden" });
    expect(takesWorkspaceControls(member)).toBe(false);
  });

  it("is unsupported when the server does not report it, whatever features says", () => {
    const forged = read(undefined, { computer_policy: { state: "on" } });
    expect(resolveFeature("computer-policy", forged)).toEqual({ availability: "gated", reason: "unsupported" });
    expect(takesWorkspaceControls(forged)).toBe(false);
  });
});
