import { describe, expect, it } from "vitest";
import { type RelayOperation, resolveOperation } from "./relay";

const ID = "1B4E28BA-2FA1-11D2-883F-0016D3CCA427";
const id = ID.toLowerCase();

async function resolve(method: string, path: string, body?: unknown): Promise<RelayOperation | number> {
  const url = new URL(`https://chat.example${path}`);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const answer = await resolveOperation(new Request(url, init), url.pathname, url.searchParams);
  return answer instanceof Response ? answer.status : answer;
}

describe("connected-source relay routes", () => {
  it("maps each read to its upstream route with a rebuilt query", async () => {
    expect(await resolve("GET", "/workspaces/ws_a/sources/bindings")).toMatchObject({
      name: "sources.bindings",
      upstreamPath: "/workspaces/ws_a/sources/bindings",
    });
    expect(await resolve("GET", `/workspaces/ws_a/sources/events?binding=${ID}&from=2026-12-18T00:00:00Z&limit=10`)).toMatchObject({
      upstreamPath: `/workspaces/ws_a/sources/events?binding=${id}&from=2026-12-18T00%3A00%3A00Z&limit=10`,
    });
    expect(await resolve("GET", `/workspaces/ws_a/sources/rows?binding=${ID}`)).toMatchObject({
      upstreamPath: `/workspaces/ws_a/sources/rows?binding=${id}`,
    });
    expect(await resolve("GET", "/workspaces/ws_a/connectors/google")).toMatchObject({
      upstreamPath: "/workspaces/ws_a/connectors/google",
    });
    expect(await resolve("GET", `/workspaces/ws_a/connectors/google/sheets/pick/${ID}`)).toMatchObject({
      upstreamPath: `/workspaces/ws_a/connectors/google/sheets/pick/${id}`,
    });
  });

  it("refuses unknown, repeated or out-of-range query keys and bad ids", async () => {
    for (const q of [
      `binding=${ID}&x=1`,
      `binding=${ID}&binding=${ID}`,
      `binding=${ID}&limit=251`,
      "binding=../x",
      "limit=5",
      `binding=${ID}&from=today`,
    ]) {
      expect(await resolve("GET", `/workspaces/ws_a/sources/events?${q}`)).toBe(400);
    }
    expect(await resolve("GET", "/workspaces/ws_a/sources/bindings?x=1")).toBe(400);
    expect(await resolve("GET", "/workspaces/ws_a/connectors/google/sheets/pick/abc")).toBe(400);
    expect(await resolve("POST", "/workspaces/ws_a/sources/rows")).toBe(405);
  });

  it("checks each step's body and refuses unknown keys, the scope included", async () => {
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/connect", { products: ["calendar", "calendar"] })).toMatchObject({
      method: "POST",
      upstreamPath: "/workspaces/ws_a/connectors/google/connect",
      body: { products: ["calendar"] },
    });
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/connect", {})).toMatchObject({ body: {} });
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/connect", { products: ["gmail"] })).toBe(400);
    // The relay sets the personal scope itself and refuses one sent by the page.
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/connect", { scope: "personal" })).toBe(400);
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/connect", { token: "x" })).toBe(400);
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/confirm", {})).toMatchObject({ body: {} });
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/confirm", { scope: "personal" })).toBe(400);
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/cancel", {})).toMatchObject({ body: {} });
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/sheets/pick", { name: "stock", preset: "stock" })).toMatchObject({
      body: { name: "stock", preset: "stock" },
    });
    expect(await resolve("POST", "/workspaces/ws_a/connectors/google/sheets/pick", { scope: "personal", name: "stock", preset: "stock" })).toBe(
      400,
    );
    expect(
      await resolve("POST", "/workspaces/ws_a/connectors/google/sheets/pick", { name: "stock", preset: "stock", spreadsheet_id: "x" }),
    ).toBe(400);
    expect(await resolve("GET", "/workspaces/ws_a/connectors/google/confirm")).toBe(405);
  });

  it("relays the person's own disconnect as a DELETE with no query", async () => {
    expect(await resolve("DELETE", "/workspaces/ws_a/connectors/google")).toMatchObject({
      name: "connectors.google.disconnect",
      method: "DELETE",
      upstreamPath: "/workspaces/ws_a/connectors/google",
    });
    expect(await resolve("DELETE", "/workspaces/ws_a/connectors/google?scope=workspace")).toBe(400);
    expect(await resolve("DELETE", "/workspaces/ws_a/sources/bindings")).toBe(405);
  });
});
