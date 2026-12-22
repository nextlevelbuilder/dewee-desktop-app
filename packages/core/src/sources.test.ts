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

  it("builds the steps without a scope, as the relay takes them", () => {
    expect(sourcesCall("connectors.google.connect", { products: ["sheets", "sheets"] }).body).toEqual({ products: ["sheets"] });
    expect(sourcesCall("connectors.google.connect", {}).body).toEqual({});
    expect(sourcesCall("connectors.google.confirm", {}).body).toEqual({});
    expect(sourcesCall("connectors.google.cancel", {}).body).toEqual({});
    // A scope a screen passes is never sent: the relay sets the personal scope itself.
    expect(sourcesCall("connectors.google.confirm", { scope: "workspace" }).body).toEqual({});
    expect(sourcesCall("connectors.google.sheets.pick", { name: "stock", preset: "stock", scope: "workspace" }).body).toEqual({
      name: "stock",
      preset: "stock",
    });
    expect(sourcesCall("connectors.google.disconnect", {})).toEqual({
      name: "connectors.google.disconnect",
      method: "DELETE",
      path: "connectors/google",
    });
    expect(() => sourcesCall("connectors.google.connect", { products: ["gmail"] })).toThrow();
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
    // Only Google's own sign-in page, never another https host.
    expect(() => parseConnect({ authorization_url: "https://evil.example/o/oauth2" })).toThrow();
    expect(() => parsePick({ picker_url: "https://x.example/p", pick_id: "1" })).toThrow();
    expect(() => parsePick({ picker_url: "https://dewee.example/v1/integrations/google/picker", pick_id: "1" })).toThrow();
    expect(parsePick({ picker_url: "https://dewee.example/v1/integrations/google/picker#t=abc", pick_id: ID })).toEqual({
      url: "https://dewee.example/v1/integrations/google/picker#t=abc",
      pickId: ID.toLowerCase(),
    });
    // The picker page takes its ticket in the fragment, never a query, and only on its own path.
    expect(() => parsePick({ picker_url: "https://dewee.example/v1/integrations/google/picker?t=abc", pick_id: ID })).toThrow();
    expect(() => parsePick({ picker_url: "https://dewee.example/elsewhere#t=abc", pick_id: ID })).toThrow();
    expect(parsePickStatus({ status: "completed", binding_id: ID })).toEqual({ state: "completed", bindingId: ID.toLowerCase() });
    expect(parsePickStatus({ status: "completed", binding_id: "../x" })).toEqual({ state: "completed" });
    expect(() => parsePickStatus({ status: "done" })).toThrow();
    expect(safeBrowserUrl("http://127.0.0.1:8080/v1/integrations/google/picker#t=1", "picker")).toBe(
      "http://127.0.0.1:8080/v1/integrations/google/picker#t=1",
    );
    expect(safeBrowserUrl("http://accounts.google.com/x", "sign-in")).toBeUndefined();
    expect(safeBrowserUrl("file:///etc/passwd", "picker")).toBeUndefined();
  });
});

describe("sourceProblem", () => {
  const err = (code: string, details?: object, retryAfterMs?: number) => new RpcError({ code, message: "", details, retryAfterMs });
  // The relay's own code, as the web BFF (`relayCode`) and the desktop host (`relay_code`) carry it.
  const relayed = (rpc: string, relayCode: string, more: object = {}, retryAfterMs?: number) => [
    err(rpc, { relayCode, ...more }, retryAfterMs),
    err(rpc, { relay_code: relayCode, ...more }, retryAfterMs),
  ];
  it("classifies by the relay's code on both transports", () => {
    for (const e of relayed("INVALID_REQUEST", "source_not_connected", { reason: "owner_authority_lost", owner_can_reconnect: false }))
      expect(sourceProblem(e)).toEqual({ kind: "not-connected", reason: "owner_authority_lost", ownerCanReconnect: false });
    for (const e of relayed("SESSION_CONFLICT", "source_not_connected", { reason: "reconnect_required", owner_can_reconnect: true }))
      expect(sourceProblem(e)).toEqual({ kind: "not-connected", reason: "reconnect_required", ownerCanReconnect: true });
    const cases: [string, string, string][] = [
      ["INVALID_REQUEST", "source_schema_mismatch", "schema"],
      ["UNAVAILABLE", "source_unavailable", "unavailable"],
      ["NOT_FOUND", "google_no_pending_connection", "expired"],
      ["INVALID_REQUEST", "google_confirmation_expired", "expired"],
      ["SESSION_CONFLICT", "google_client_not_configured", "not-set-up"],
      ["UNAVAILABLE", "google_handoff_unavailable", "not-set-up"],
      ["UNAVAILABLE", "google_picker_unavailable", "picker-unavailable"],
      ["PERMISSION_DENIED", "scope_required", "sign-in-again"],
      ["PERMISSION_DENIED", "forbidden", "forbidden"],
      ["NOT_FOUND", "not_found", "gone"],
      ["UNAVAILABLE", "client_unavailable", "off"],
    ];
    for (const [rpc, code, kind] of cases) for (const e of relayed(rpc, code)) expect(sourceProblem(e).kind, code).toBe(kind);
    for (const e of relayed("RATE_LIMITED", "source_rate_limited", {}, 12_000))
      expect(sourceProblem(e)).toEqual({ kind: "rate-limited", retryAfterSeconds: 12 });
  });

  it("falls back to the client's code when no relay code came", () => {
    expect(sourceProblem(err("RATE_LIMITED", undefined, 1500))).toEqual({ kind: "rate-limited", retryAfterSeconds: 2 });
    expect(sourceProblem(err("SOURCE_SCHEMA_MISMATCH")).kind).toBe("schema");
    expect(sourceProblem(err("UNAVAILABLE")).kind).toBe("unavailable");
    expect(sourceProblem(err("NOT_FOUND")).kind).toBe("gone");
    expect(sourceProblem(new Error("x")).kind).toBe("other");
  });
});
