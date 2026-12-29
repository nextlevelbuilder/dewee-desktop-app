import { describe, expect, it } from "vitest";
import { resolveOperation } from "./relay";

const KEY = "00000000-0000-4000-8000-0000000000b1";
const PATH = "/workspaces/ws_1/knowledge/documents";
const body = { agent_id: "support", title: "Refunds", content: "# Refunds", scope: "personal" };

const resolve = (sent: unknown, headers: Record<string, string> = { "idempotency-key": KEY }, search = "") =>
  resolveOperation(
    new Request(`https://chat.example${PATH}${search}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(sent),
    }),
    PATH,
    new URLSearchParams(search),
  );

describe("adding a knowledge document through the relay", () => {
  it("forwards the four fields under the person's key", async () => {
    expect(await resolve(body)).toEqual({
      name: "knowledge.document.create",
      method: "POST",
      upstreamPath: PATH,
      body,
      idempotencyKey: KEY,
      stream: false,
    });
  });

  it("refuses a missing key, a query and a body with anything else", async () => {
    for (const answer of [
      resolve(body, {}),
      resolve(body, { "idempotency-key": "retry-1" }),
      resolve({ ...body, path: "a.md" }),
      resolve({ ...body, scope: "private" }),
      resolve(body, { "idempotency-key": KEY }, "?x=1"),
    ]) {
      expect(((await answer) as Response).status).toBe(400);
    }
  });
});
