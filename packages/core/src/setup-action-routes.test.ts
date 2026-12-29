import { describe, expect, it } from "vitest";
import { DEMO_CAPABILITIES } from "./capabilities";
import { chatTurnOf, setupActionsOf, setupRespondOf } from "./client-relay";
import { parseCapabilityRead, resolveFeature } from "./server-capabilities";
import { serverKnowsActionsScope, setupRespondBody, setupResponseOf } from "./setup-action-routes";

const ID = "00000000-0000-4000-8000-0000000000a1";
const KEY = "agent:helper:app:direct:usr-1-0001";
const refused = expect.objectContaining({ code: "INVALID_REQUEST" });

describe("setup action routes", () => {
  it("knows the sign-in scope only from a check that says exactly true", () => {
    expect(serverKnowsActionsScope({ supports: { setup_actions: true } })).toBe(true);
    for (const meta of [
      undefined,
      null,
      {},
      [],
      { supports: null },
      { supports: [] },
      { supports: { workspace_search: true } },
      { supports: { setup_actions: false } },
      { supports: { setup_actions: "true" } },
      { supports: { setup_actions: 1 } },
      { setup_actions: true },
    ])
      expect(serverKnowsActionsScope(meta), JSON.stringify(meta)).toBe(false);
  });

  it("is on its own server entry, whatever the DevBoxes' entry says", () => {
    const read = (devbox?: string, actions?: string) => {
      const entry = (name: string, state?: string) => (state ? { [name]: { state } } : {});
      const features = { chat: { state: "on" }, ...entry("devbox", devbox), ...entry("actions", actions) };
      const map = parseCapabilityRead({ contract_version: "2026-12-15", features }) ?? {};
      return (["workbench", "setup-actions"] as const).map((id) => resolveFeature(id, map).availability);
    };
    expect(read("on", "on")).toEqual(["live", "live"]);
    expect(read("on")).toEqual(["live", "gated"]);
    expect(read(undefined, "on")).toEqual(["gated", "live"]);
    expect(read("on", "scope_required")).toEqual(["live", "gated"]);
    expect(read("scope_required", "on")).toEqual(["gated", "live"]);
  });

  it("is live only while the server reports the group on, and never from the demo map", () => {
    expect(DEMO_CAPABILITIES["setup-actions"]).toBe("dark");
    const group = (state?: string) =>
      resolveFeature(
        "setup-actions",
        parseCapabilityRead({
          contract_version: "2026-12-15",
          features: { chat: { state: "on" }, ...(state ? { actions: { state } } : {}) },
        }) ?? {},
      );
    expect(group("on")).toEqual({ availability: "live" });
    expect(group("scope_required")).toEqual({ availability: "gated", reason: "scope-required" });
    expect(group("forbidden")).toEqual({ availability: "gated", reason: "forbidden" });
    expect(group().availability).toBe("gated");
  });

  it.each([
    {},
    { selected: ["friendly"] },
    { selected: ["a", "b"], free_text: "Both, please." },
    { free_text: "x".repeat(2000) },
    { decision: "confirm" },
    { decision: "cancel" },
    { files: ["sealed:abc"] },
  ])("takes the answer %j", (response) => {
    expect(setupResponseOf(response)).toEqual(response);
    expect(setupRespondBody({ response })).toEqual({ response });
  });

  it.each([
    [undefined],
    [null],
    [[]],
    [{ secret: "x" }],
    [{ selected: ["a"], secret: { api_key: "x" } }],
    [{ fields: { region: "eu" } }],
    [{ selected: [] }],
    [{ selected: ["a", "a"] }],
    [{ selected: ["Not A Code"] }],
    [{ selected: "a" }],
    [{ selected: Array.from({ length: 13 }, (_, i) => `o${i}`) }],
    [{ free_text: "   " }],
    [{ free_text: "x".repeat(2001) }],
    [{ free_text: "\ud800" }],
    [{ free_text: "😀".repeat(2000), selected: Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(64, "o")) }],
    [{ decision: "yes" }],
    [{ decision: "confirm", selected: ["a"] }],
    [{ files: [] }],
    [{ files: ["a\nb"] }],
    [{ files: ["a"], decision: "confirm" }],
  ])("refuses the answer %j", (response) => {
    expect(setupResponseOf(response)).toBeNull();
    expect(() => setupRespondOf({ actionId: ID, response })).toThrow(refused);
  });

  it("takes a respond body of exactly one field", () => {
    expect(setupRespondBody({ response: {}, secret: { key: "x" } })).toBeNull();
    expect(setupRespondBody({})).toBeNull();
  });

  it("checks the params of both methods", () => {
    expect(setupActionsOf({ sessionKey: KEY, extra: 1 })).toEqual({ sessionKey: KEY });
    expect(setupActionsOf({ sessionKey: KEY, status: "pending" })).toEqual({ sessionKey: KEY, status: "pending" });
    expect(setupActionsOf({ sessionKey: KEY, status: "resolved" })).toEqual({ sessionKey: KEY, status: "resolved" });
    for (const raw of [undefined, {}, { sessionKey: "" }, { sessionKey: "k".repeat(257) }, { sessionKey: KEY, status: "failed" }])
      expect(() => setupActionsOf(raw)).toThrow(refused);
    expect(setupRespondOf({ actionId: ID, response: { decision: "cancel" } })).toEqual({ actionId: ID, response: { decision: "cancel" } });
    expect(() => setupRespondOf({ actionId: "../x", response: {} })).toThrow(refused);
  });

  it("lets a turn say something or hand over a card, never both", () => {
    expect(chatTurnOf({ message: "Hi", sessionKey: KEY })).toEqual({ message: "Hi" });
    expect(chatTurnOf({ setupActionId: ID, sessionKey: KEY, message: "" })).toEqual({ message: "", setupActionId: ID });
    for (const raw of [
      {},
      { message: "" },
      { setupActionId: "x", sessionKey: KEY },
      { setupActionId: ID },
      { setupActionId: ID, sessionKey: KEY, message: "Hi" },
      { setupActionId: ID, sessionKey: KEY, media: [] },
    ])
      expect(() => chatTurnOf(raw), JSON.stringify(raw)).toThrow(refused);
  });
});
