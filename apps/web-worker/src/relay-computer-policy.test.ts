import { describe, expect, it } from "vitest";
import { resolveOperation } from "./relay";

const POLICY = "/workspaces/ws_1/computer/policy";

const resolve = (method: string, path: string, sent?: unknown) =>
  resolveOperation(
    new Request(`https://chat.example${path}`, {
      method,
      ...(sent === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(sent) }),
    }),
    path,
    new URLSearchParams(),
  );

describe("the workspace Computer Use policy through the relay", () => {
  it("forwards a read and a change", async () => {
    expect(await resolve("GET", POLICY)).toMatchObject({ method: "GET", upstreamPath: POLICY });
    const change = { preset: "strict", add_rules: [{ effect: "deny", resource: "app:com.apple.mail" }] };
    expect(await resolve("PUT", POLICY, change)).toMatchObject({ method: "PUT", upstreamPath: POLICY, body: change });
  });

  it("refuses other fields, rules that would grant more, and other methods", async () => {
    for (const [answer, status] of [
      [resolve("PUT", POLICY, { preset: "strict", actor_user_id: "someone" }), 400],
      [resolve("PUT", POLICY, { add_rules: [{ effect: "allow", risk: "high" }] }), 400],
      [resolve("PUT", POLICY, {}), 400],
      [resolve("POST", POLICY, { preset: "strict" }), 405],
      [resolve("DELETE", POLICY), 405],
    ] as const) {
      expect(((await answer) as Response).status).toBe(status);
    }
  });
});
