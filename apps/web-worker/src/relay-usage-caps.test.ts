import { describe, expect, it } from "vitest";
import { resolveOperation } from "./relay";

const ID = "00000000-0000-4000-8000-0000000000c1";
const CAPS = "/workspaces/ws_1/usage/caps";

const resolve = (method: string, path: string, sent?: unknown) =>
  resolveOperation(
    new Request(`https://chat.example${path}`, {
      method,
      ...(sent === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(sent) }),
    }),
    path,
    new URLSearchParams(),
  );

describe("spend cap writes through the relay", () => {
  it("forwards a create, a change and a delete", async () => {
    const policy = { window: "month", max_cost_micros: 5_000_000 };
    expect(await resolve("POST", CAPS, policy)).toMatchObject({ method: "POST", upstreamPath: CAPS, body: policy });
    expect(await resolve("PATCH", `${CAPS}/${ID}`, { max_tokens: null })).toMatchObject({
      method: "PATCH",
      upstreamPath: `${CAPS}/${ID}`,
      body: { max_tokens: null },
    });
    expect(await resolve("DELETE", `${CAPS}/${ID}`)).toMatchObject({ method: "DELETE", upstreamPath: `${CAPS}/${ID}` });
  });

  it("refuses other fields, ids and methods", async () => {
    for (const [answer, status] of [
      [resolve("POST", CAPS, { window: "month", max_tokens: 1, agent_id: "a" }), 400],
      [resolve("PATCH", `${CAPS}/${ID}`, { window: "day" }), 400],
      [resolve("DELETE", `${CAPS}/p1`), 400],
      [resolve("PUT", `${CAPS}/${ID}`, {}), 405],
    ] as const) {
      expect(((await answer) as Response).status).toBe(status);
    }
  });
});
