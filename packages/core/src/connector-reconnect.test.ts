import { describe, expect, it } from "vitest";
import { connectorReconnectOf, mapConnectorReconnect } from "./client-relay";
import { RECONNECT_KEY, reconnectHandoff } from "./connector-reconnect";

const MCP = "mcp_6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
const KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const SERVER = "https://dewee.acme.example";
const LINK = "https://dewee.acme.example/workspaces/ws_1/mcp/6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b?tab=credentials";
const AT = "2026-12-13T05:10:00.000Z";

describe("the reconnect key", () => {
  it("is a UUID in any case, never trimmed", () => {
    expect(RECONNECT_KEY.test(KEY)).toBe(true);
    expect(RECONNECT_KEY.test(KEY.toUpperCase())).toBe(true);
    expect(RECONNECT_KEY.test(globalThis.crypto.randomUUID())).toBe(true);
    for (const bad of ["", "retry-1", ` ${KEY}`, `${KEY} `, `${KEY}﻿`, `${KEY}\n`, KEY.replaceAll("-", "")])
      expect(RECONNECT_KEY.test(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("the reconnect answer a host passes on", () => {
  it("is rebuilt from its two fields when the link is https on the signed-in server", () => {
    expect(reconnectHandoff({ handoff_url: LINK, expires_at: AT, extra: "dropped" }, SERVER)).toEqual({
      handoff_url: LINK,
      expires_at: AT,
    });
    // The default port written out is the same origin, and a server given with a path still names its origin.
    expect(reconnectHandoff({ handoff_url: "https://dewee.acme.example:443/x", expires_at: AT }, SERVER)).not.toBeNull();
    expect(reconnectHandoff({ handoff_url: LINK, expires_at: AT }, `${SERVER}/`)).not.toBeNull();
  });

  it("is refused for a link anywhere else, with user info, or not https, and for a malformed expiry", () => {
    for (const handoff_url of [
      "https://dewee.acme.example.evil.example/x",
      "https://acme.example/x",
      "https://dewee.acme.example:8443/x",
      "http://dewee.acme.example/x",
      "https://a:b@dewee.acme.example/x",
      "javascript:alert(1)",
      "/workspaces/ws_1",
      "not a url",
    ])
      expect(reconnectHandoff({ handoff_url, expires_at: AT }, SERVER), handoff_url).toBeNull();
    for (const expires_at of ["", 5, null, "2026\n12", "\u0085", "a".repeat(65)])
      expect(reconnectHandoff({ handoff_url: LINK, expires_at }, SERVER), JSON.stringify(expires_at)).toBeNull();
    for (const body of [null, [], "x", { handoff_url: LINK }, { expires_at: AT }])
      expect(reconnectHandoff(body, SERVER), JSON.stringify(body)).toBeNull();
    // 64 UTF-16 code units, as the desktop host counts them too: 32 astral characters fit, 33 do not.
    expect(reconnectHandoff({ handoff_url: LINK, expires_at: "😀".repeat(32) }, SERVER)).not.toBeNull();
    expect(reconnectHandoff({ handoff_url: LINK, expires_at: "😀".repeat(33) }, SERVER)).toBeNull();
  });
});

describe("connectors.reconnect in the client", () => {
  it("takes a connector id and a UUID key, both checked and never trimmed, before any request", () => {
    expect(connectorReconnectOf({ connectorId: MCP, idempotencyKey: KEY })).toEqual({ connectorId: MCP, idempotencyKey: KEY });
    for (const bad of [
      undefined,
      {},
      { connectorId: MCP },
      { idempotencyKey: KEY },
      { connectorId: ` ${MCP}`, idempotencyKey: KEY },
      { connectorId: `${MCP}﻿`, idempotencyKey: KEY },
      { connectorId: `${MCP}/reconnect`, idempotencyKey: KEY },
      { connectorId: MCP, idempotencyKey: "retry-1" },
      { connectorId: MCP, idempotencyKey: ` ${KEY}` },
    ])
      expect(() => connectorReconnectOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("maps the answer to {handoffUrl, expiresAt}, a link it will not pass on to a refusal, and anything else to an unreadable record", () => {
    expect(mapConnectorReconnect({ handoff_url: LINK, expires_at: AT })).toEqual({ handoffUrl: LINK, expiresAt: AT });
    for (const raw of [
      { handoff_url: "http://dewee.acme.example/x", expires_at: AT },
      { handoff_url: "https://a@dewee.acme.example/x", expires_at: AT },
      { handoff_url: "nope", expires_at: AT },
    ])
      expect(mapConnectorReconnect(raw), JSON.stringify(raw)).toEqual({ linkRefused: true });
    for (const raw of [null, {}, { handoff_url: LINK }, { expires_at: AT }, { handoff_url: 5, expires_at: AT }])
      expect(mapConnectorReconnect(raw), JSON.stringify(raw)).toEqual({});
  });
});
