import { describe, expect, it } from "vitest";
import {
  parseBindings,
  parseConnect,
  parseEvents,
  parseGoogleStatus,
  parsePick,
  parsePickStatus,
  parseRows,
  safeBrowserUrl,
  sourceProblem,
  sourcesCall,
} from "./sources";
import { RpcError } from "./transport";

const ID = "1B4E28BA-2FA1-11D2-883F-0016D3CCA427";

describe("sourcesCall", () => {
  it("builds each read from checked parts only", () => {
    expect(sourcesCall("sources.bindings.list", { extra: "x" })).toEqual({
      name: "sources.bindings",
      method: "GET",
      path: "sources/bindings",
    });
    expect(sourcesCall("sources.events.list", { bindingId: ID, from: "2026-12-18T00:00:00Z", limit: 50 }).path).toBe(
      `sources/events?binding=${ID.toLowerCase()}&from=2026-12-18T00%3A00%3A00Z&limit=50`,
    );
    expect(sourcesCall("sources.rows.read", { bindingId: ID, offset: 0, limit: 1000 }).path).toBe(
      `sources/rows?binding=${ID.toLowerCase()}&offset=0&limit=1000`,
    );
    expect(sourcesCall("connectors.google.sheets.pick.status", { pickId: ID }).path).toBe(
      `connectors/google/sheets/pick/${ID.toLowerCase()}`,
    );
  });

  it("refuses a bad id, range or limit before any request", () => {
    for (const p of [
      { bindingId: "../x" },
      { bindingId: ID, from: "tomorrow" },
      { bindingId: ID, limit: 0 },
      { bindingId: ID, limit: 251 },
    ]) {
      expect(() => sourcesCall("sources.events.list", p)).toThrow(/not valid/);
    }
    expect(() => sourcesCall("sources.rows.read", { bindingId: ID, limit: 1001 })).toThrow(/not valid/);
    expect(() => sourcesCall("connectors.google.sheets.pick.status", { pickId: "a/b" })).toThrow(/not valid/);
  });

  it("builds the steps with the personal scope by default", () => {
    expect(sourcesCall("connectors.google.connect", { products: ["sheets", "sheets"] }).body).toEqual({
      scope: "personal",
      products: ["sheets"],
    });
    expect(sourcesCall("connectors.google.confirm", {}).body).toEqual({ scope: "personal" });
    expect(sourcesCall("connectors.google.sheets.pick", { name: "stock", preset: "stock", scope: "workspace" }).body).toEqual({
      scope: "workspace",
      name: "stock",
      preset: "stock",
    });
    expect(() => sourcesCall("connectors.google.connect", { products: ["gmail"] })).toThrow();
    expect(() => sourcesCall("connectors.google.confirm", { scope: "everyone" })).toThrow();
    expect(() => sourcesCall("connectors.google.sheets.pick", { name: "Stock list", preset: "stock" })).toThrow();
    expect(() => sourcesCall("connectors.google.sheets.pick", { name: "stock", preset: "payroll" })).toThrow();
  });
});

describe("answers", () => {
  it("keeps only bindings it can read", () => {
    const list = parseBindings({
      bindings: [
        {
          id: ID,
          name: "stock",
          kind: "table",
          scope: "workspace",
          columns: [
            { name: "qty", type: "number" },
            { name: "x", type: "date" },
          ],
        },
        { id: "nope", name: "x", kind: "table" },
        { id: ID, name: "y", kind: "folder" },
      ],
    });
    expect(list).toEqual([
      {
        id: ID.toLowerCase(),
        name: "stock",
        source: "google",
        kind: "table",
        scope: "workspace",
        title: "stock",
        columns: [{ name: "qty", type: "number" }],
        owned: false,
      },
    ]);
  });

  it("never shows an answer without a snapshot time as current data", () => {
    expect(() => parseEvents({ events: [] }, ID)).toThrow();
    expect(() => parseRows({ rows: [] }, ID)).toThrow();
  });

  it("maps rows to the declared columns only", () => {
    const page = parseRows(
      { snapshot_at: "t", columns: [{ name: "sku", type: "string" }], rows: [{ sku: "A", secret: "x" }, { sku: { o: 1 } }], total_rows: 9 },
      ID,
    );
    expect(page.rows).toEqual([{ sku: "A" }, { sku: null }]);
    expect(page.totalRows).toBe(9);
  });

  it("reads the status and the browser handoffs", () => {
    const s = parseGoogleStatus({
      handoff_available: true,
      connections: [
        { scope: "personal", status: "pending_confirmation", google_email: "a@b.c", products: ["calendar", "x"] },
        { status: "weird" },
      ],
    });
    expect(s.connections).toEqual([{ scope: "personal", status: "pending_confirmation", googleEmail: "a@b.c", products: ["calendar"] }]);
    expect(s.pickerAvailable).toBe(false);
    expect(parseConnect({ authorization_url: "https://accounts.google.com/x" }).url).toBe("https://accounts.google.com/x");
    expect(() => parseConnect({ authorization_url: "http://evil.example/x" })).toThrow();
    expect(() => parsePick({ picker_url: "https://x.example/p", pick_id: "1" })).toThrow();
    expect(parsePickStatus({ status: "completed", binding_id: ID })).toEqual({ state: "completed", bindingId: ID });
    expect(() => parsePickStatus({ status: "done" })).toThrow();
    expect(safeBrowserUrl("http://127.0.0.1:8080/cb")).toBe("http://127.0.0.1:8080/cb");
    expect(safeBrowserUrl("file:///etc/passwd")).toBeUndefined();
  });
});

describe("sourceProblem", () => {
  const err = (code: string, details?: object, retryAfterMs?: number) => new RpcError({ code, message: "", details, retryAfterMs });
  it("tells the states a screen explains apart", () => {
    expect(sourceProblem(err("SOURCE_NOT_CONNECTED", { reason: "owner_authority_lost", owner_can_reconnect: false }))).toEqual({
      kind: "not-connected",
      reason: "owner_authority_lost",
      ownerCanReconnect: false,
    });
    expect(sourceProblem(err("source_not_connected")).kind).toBe("not-connected");
    expect(sourceProblem(err("SOURCE_SCHEMA_MISMATCH")).kind).toBe("schema");
    expect(sourceProblem(err("SOURCE_RATE_LIMITED", { retry_after_seconds: 12 }))).toEqual({ kind: "rate-limited", retryAfterSeconds: 12 });
    expect(sourceProblem(err("RATE_LIMITED", undefined, 1500))).toEqual({ kind: "rate-limited", retryAfterSeconds: 2 });
    expect(sourceProblem(err("GOOGLE_CONFIRMATION_EXPIRED")).kind).toBe("expired");
    expect(sourceProblem(err("PERMISSION_DENIED")).kind).toBe("forbidden");
    expect(sourceProblem(err("NOT_FOUND")).kind).toBe("off");
    expect(sourceProblem(new Error("x")).kind).toBe("other");
  });
});
