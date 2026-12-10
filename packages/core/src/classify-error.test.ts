import { describe, expect, it } from "vitest";
import { classifyError, type ErrorKind } from "./classify-error";
import { createFixtureTransport } from "./fixture-transport";
import { createSignedOutTransport } from "./signed-out-transport";
import { RpcError } from "./transport";

const rpc = (code: string, extra: { retryable?: boolean; details?: unknown } = {}) => new RpcError({ code, message: code, ...extra });

/** An RpcError built the way a relay builds one: from JSON it did not author. */
const fromJson = (json: string) => new RpcError(JSON.parse(json));

/**
 * Every code the Gateway RPC layer sends today, the rest of the Gateway's shared catalog,
 * the client's own UNAUTHENTICATED and WORKSPACE_UNCONFIRMED, and the proposed METHOD_NOT_FOUND.
 */
const EXPECTED: ReadonlyArray<readonly [code: string, kind: ErrorKind, retryable: boolean]> = [
  ["UNAUTHENTICATED", "signed-out", false],
  ["IDENTITY_REQUIRED", "signed-out", false],
  ["IDENTITY_LINK_REQUIRED", "signed-out", false],
  ["LINK_EXPIRED", "signed-out", false],
  ["LINK_REVOKED", "signed-out", false],
  ["NOT_PAIRED", "signed-out", false],
  ["UNAUTHORIZED", "denied", false],
  ["PERMISSION_DENIED", "denied", false],
  ["POLICY_DENIED", "denied", false],
  ["IDENTITY_CONFLICT", "denied", false],
  ["resource_grant_provider_not_granted", "denied", false],
  ["TENANT_ACCESS_REVOKED", "not-member", false],
  ["NOT_FOUND", "not-found", false],
  ["TENANT_NOT_FOUND", "not-found", false],
  ["NOT_IMPLEMENTED", "unsupported", false],
  ["INCOMPATIBLE_VERSION", "unsupported", false],
  ["CLIENT_OUTDATED", "unsupported", false],
  ["METHOD_NOT_FOUND", "unsupported", false],
  ["INVALID_REQUEST", "invalid", false],
  ["TENANT_SELECTION_REQUIRED", "invalid", false],
  ["REQUEST_TOO_LARGE", "invalid", false],
  ["IDEMPOTENCY_KEY_INVALID", "invalid", false],
  ["IDEMPOTENCY_KEY_REUSED", "invalid", false],
  ["RATE_LIMITED", "rate-limited", true],
  ["RESOURCE_EXHAUSTED", "rate-limited", true],
  ["UNAVAILABLE", "unavailable", true],
  ["SOURCE_UNAVAILABLE", "unavailable", true],
  ["AGENT_TIMEOUT", "unavailable", true],
  ["WORKSPACE_UNCONFIRMED", "unavailable", true],
  // A side effect by default: an unflagged INTERNAL is transient only on a read (see the operation tests).
  ["INTERNAL", "unknown", false],
  ["ALREADY_EXISTS", "unknown", false],
  ["VERSION_CONFLICT", "unknown", false],
  ["SESSION_CONFLICT", "unknown", false],
  ["FAILED_PRECONDITION", "unknown", false],
  ["NOT_LINKED", "unknown", false],
  ["IDEMPOTENCY_IN_PROGRESS", "unknown", false],
  ["CHALLENGE_REQUIRED", "unknown", false],
  ["CANCELLED", "unknown", false],
];

describe("classifyError: Gateway codes", () => {
  it.each(EXPECTED)("%s is %s (retryable %s without a server flag)", (code, kind, retryable) => {
    expect(classifyError(rpc(code))).toEqual({ kind, retryable, serverRetryable: false, code });
  });

  it("classifies the signed-out transport's own rejection as signed-out", async () => {
    const error = await createSignedOutTransport("desktop")
      .request("agents.list")
      .catch((e: unknown) => e);
    expect(classifyError(error)).toEqual({ kind: "signed-out", retryable: false, serverRetryable: false, code: "UNAUTHENTICATED" });
  });

  it("does not offer a retry for a method demo mode does not serve", async () => {
    const error = await createFixtureTransport({})
      .request("usage.summary")
      .catch((e: unknown) => e);
    expect(classifyError(error)).toEqual({ kind: "unavailable", retryable: false, serverRetryable: false, code: "UNAVAILABLE" });
  });

  it("is case-sensitive and ignores prototype keys", () => {
    expect(classifyError(rpc("not_found")).kind).toBe("unknown");
    expect(classifyError(rpc("constructor")).kind).toBe("unknown");
    expect(classifyError({ code: "__proto__" }).kind).toBe("unknown");
  });

  it("never offers a plain retry for CHALLENGE_REQUIRED, even when it is flagged retryable", () => {
    // The flag means "resend with the solved challenge", which this client cannot do.
    expect(classifyError(rpc("CHALLENGE_REQUIRED", { retryable: true }))).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
      code: "CHALLENGE_REQUIRED",
    });
    expect(classifyError({ code: "CHALLENGE_REQUIRED", retryable: true }).serverRetryable).toBe(false);
  });

  it("never offers a retry for a read this client cancelled itself, even flagged retryable", () => {
    expect(classifyError(rpc("CANCELLED", { retryable: true }), { operation: "read" })).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
      code: "CANCELLED",
    });
  });
});

describe("classifyError: expired session versus denial", () => {
  it("reads UNAUTHORIZED on a live connection as a denial", () => {
    expect(classifyError(rpc("UNAUTHORIZED"), { connection: "connected" }).kind).toBe("denied");
  });

  it("reads UNAUTHORIZED and TENANT_ACCESS_REVOKED as signed-out once the transport is signed out", () => {
    expect(classifyError(rpc("UNAUTHORIZED"), { connection: "signed-out" })).toEqual({
      kind: "signed-out",
      retryable: false,
      serverRetryable: false,
      code: "UNAUTHORIZED",
    });
    expect(classifyError(rpc("TENANT_ACCESS_REVOKED"), { connection: "signed-out" }).kind).toBe("signed-out");
  });

  it("keeps unambiguous codes when the transport is signed out", () => {
    expect(classifyError(rpc("NOT_FOUND"), { connection: "signed-out" }).kind).toBe("not-found");
    expect(classifyError(rpc("PERMISSION_DENIED"), { connection: "signed-out" }).kind).toBe("denied");
  });

  it("treats a reauthenticate remediation as signed-out whatever the code", () => {
    const details = { remediation: { action: "reauthenticate", audience: "end_user" } };
    expect(classifyError(rpc("PERMISSION_DENIED", { details })).kind).toBe("signed-out");
    expect(classifyError({ code: "SOMETHING_NEW", details }).kind).toBe("signed-out");
  });

  it("keeps the code's kind for other remediations and malformed details", () => {
    const contactAdmin = { remediation: { action: "contact_admin", audience: "end_user" } };
    expect(classifyError(rpc("PERMISSION_DENIED", { details: contactAdmin })).kind).toBe("denied");
    expect(classifyError(rpc("UNAUTHORIZED", { details: { remediation: "reauthenticate" } })).kind).toBe("denied");
    expect(classifyError(rpc("UNAUTHORIZED", { details: { remediation: null } })).kind).toBe("denied");
    expect(classifyError(rpc("UNAUTHORIZED", { details: "reauthenticate" })).kind).toBe("denied");
  });
});

describe("classifyError: read or side effect", () => {
  it("treats an unflagged INTERNAL as transient on a read", () => {
    const read = { kind: "unknown", retryable: true, serverRetryable: false, code: "INTERNAL" };
    expect(classifyError(rpc("INTERNAL"), { operation: "read" })).toEqual(read);
    expect(classifyError({ code: "INTERNAL" }, { connection: "connected", operation: "read" })).toEqual(read);
  });

  it("classifies as a side effect when the operation is not given, so an omission never makes INTERNAL retryable", () => {
    const effect = { kind: "unknown", retryable: false, serverRetryable: false, code: "INTERNAL" };
    expect(classifyError(rpc("INTERNAL"))).toEqual(effect);
    expect(classifyError(rpc("INTERNAL"), {})).toEqual(effect);
    expect(classifyError(rpc("INTERNAL"), { operation: undefined })).toEqual(effect);
    expect(classifyError({ code: "INTERNAL" }, { connection: "connected" })).toEqual(effect);
  });

  it("keeps an explicit retryable: false final on a read", () => {
    expect(classifyError(rpc("INTERNAL", { retryable: false }), { operation: "read" })).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
      code: "INTERNAL",
    });
  });

  it("never makes INTERNAL retryable for a side effect, whose outcome is unknown", () => {
    expect(classifyError(rpc("INTERNAL"), { operation: "effect" })).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
      code: "INTERNAL",
    });
    expect(classifyError(rpc("INTERNAL", { retryable: true }), { operation: "effect" }).serverRetryable).toBe(true);
  });

  it("changes nothing else between a read and a side effect", () => {
    for (const [code, kind, retryable] of EXPECTED) {
      expect(classifyError(rpc(code), { operation: "effect" })).toEqual({ kind, retryable, serverRetryable: false, code });
      if (code === "INTERNAL") continue;
      expect(classifyError(rpc(code), { operation: "read" })).toEqual({ kind, retryable, serverRetryable: false, code });
    }
    expect(classifyError(rpc("SOMETHING_NEW")).retryable).toBe(false);
    expect(classifyError(new Error("socket closed"), { operation: "read" }).retryable).toBe(false);
  });
});

describe("classifyError: retryable precedence", () => {
  it("uses the kind's default when the server sent no flag", () => {
    expect(classifyError(rpc("UNAVAILABLE")).retryable).toBe(true);
    expect(classifyError(rpc("PERMISSION_DENIED")).retryable).toBe(false);
  });

  it("lets an explicit server false override a retryable kind", () => {
    expect(classifyError(rpc("UNAVAILABLE", { retryable: false }))).toEqual({
      kind: "unavailable",
      retryable: false,
      serverRetryable: false,
      code: "UNAVAILABLE",
    });
    expect(classifyError({ code: "RATE_LIMITED", retryable: false }).retryable).toBe(false);
  });

  it("lets an explicit server true override a non-retryable kind", () => {
    // A busy session arrives as FAILED_PRECONDITION with retryable: true.
    expect(classifyError(rpc("FAILED_PRECONDITION", { retryable: true }))).toEqual({
      kind: "unknown",
      retryable: true,
      serverRetryable: true,
      code: "FAILED_PRECONDITION",
    });
    expect(classifyError(rpc("INVALID_REQUEST", { retryable: true })).retryable).toBe(true);
  });

  it("takes an unknown code's retryable value from the server flag only", () => {
    expect(classifyError(rpc("SOMETHING_NEW"))).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
      code: "SOMETHING_NEW",
    });
    expect(classifyError(rpc("SOMETHING_NEW", { retryable: true }))).toEqual({
      kind: "unknown",
      retryable: true,
      serverRetryable: true,
      code: "SOMETHING_NEW",
    });
  });

  it("ignores a retryable value that is not a boolean", () => {
    expect(classifyError({ code: "UNAVAILABLE", retryable: "no" }).retryable).toBe(true);
    expect(classifyError({ code: "SOMETHING_NEW", retryable: 1 }).retryable).toBe(false);
  });

  it("offers a read retry for an unflagged UNAVAILABLE, but not a side-effect retry", () => {
    // Unflagged UNAVAILABLE also answers permanent refusals, so only the server's own
    // flag may gate a retry that repeats a side effect.
    expect(classifyError(rpc("UNAVAILABLE"))).toEqual({
      kind: "unavailable",
      retryable: true,
      serverRetryable: false,
      code: "UNAVAILABLE",
    });
    expect(classifyError(rpc("UNAVAILABLE", { retryable: true })).serverRetryable).toBe(true);
    expect(classifyError(rpc("RESOURCE_EXHAUSTED")).serverRetryable).toBe(false);
  });
});

describe("classifyError: copies of an RpcError", () => {
  it("keeps 'no flag' apart from an explicit false through a spread", () => {
    // A spread keeps the own fields but loses the class, and its retryable reads false.
    const unflagged = { ...rpc("UNAVAILABLE") };
    expect(unflagged.retryable).toBe(false);
    expect(classifyError(unflagged)).toEqual({
      kind: "unavailable",
      retryable: true,
      serverRetryable: false,
      code: "UNAVAILABLE",
    });
    expect(classifyError({ ...rpc("UNAVAILABLE", { retryable: false }) }).retryable).toBe(false);
    expect(classifyError({ ...rpc("UNAVAILABLE", { retryable: true }) }).serverRetryable).toBe(true);
  });

  it("keeps 'no flag' apart from an explicit false through a JSON round trip", () => {
    const roundTrip = (error: RpcError) => fromJson(JSON.stringify(error));
    expect(classifyError(roundTrip(rpc("UNAVAILABLE"))).retryable).toBe(true);
    expect(classifyError(roundTrip(rpc("UNAVAILABLE", { retryable: false }))).retryable).toBe(false);
    expect(roundTrip(rpc("UNAVAILABLE")).retryableFlag).toBeUndefined();
  });

  it("type-checks a copied flag rather than trusting it", () => {
    expect(classifyError({ code: "UNAVAILABLE", retryable: false, retryableFlag: "false" })).toEqual({
      kind: "unavailable",
      retryable: true,
      serverRetryable: false,
      code: "UNAVAILABLE",
    });
  });
});

describe("classifyError: missing or odd shapes", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "UNAUTHORIZED"],
    ["a number", 401],
    ["a plain Error", new Error("socket closed")],
    ["an object without a code", { message: "boom" }],
    ["a non-string code", { code: 403 }],
    ["an empty code", { code: "" }],
  ])("returns unknown, not retryable, without a code for %s", (_label, error) => {
    expect(classifyError(error)).toEqual({ kind: "unknown", retryable: false, serverRetryable: false });
  });

  it("classifies a plain object with a Gateway code like an RpcError", () => {
    expect(classifyError({ code: "NOT_FOUND" })).toEqual({
      kind: "not-found",
      retryable: false,
      serverRetryable: false,
      code: "NOT_FOUND",
    });
    expect(classifyError({ code: "RATE_LIMITED", retryable: true, retryAfterMs: 1000 })).toEqual({
      kind: "rate-limited",
      retryable: true,
      serverRetryable: true,
      code: "RATE_LIMITED",
    });
  });

  it("honours an explicit server true even when the shape has no code", () => {
    expect(classifyError({ retryable: true })).toEqual({ kind: "unknown", retryable: true, serverRetryable: true });
  });

  it("treats an RpcError with an empty code as having none", () => {
    expect(classifyError(rpc(""))).toEqual({ kind: "unknown", retryable: false, serverRetryable: false });
  });

  it("applies the same type guards to an RpcError built from JSON", () => {
    const stringFlag = fromJson('{"code":"UNAVAILABLE","message":"x","retryable":"false"}');
    expect(classifyError(stringFlag)).toEqual({
      kind: "unavailable",
      retryable: true,
      serverRetryable: false,
      code: "UNAVAILABLE",
    });
    expect(classifyError(fromJson('{"code":"SOMETHING_NEW","message":"x","retryable":"true"}')).retryable).toBe(false);
    expect(classifyError(fromJson('{"code":503,"message":"x"}'))).toEqual({
      kind: "unknown",
      retryable: false,
      serverRetryable: false,
    });
  });
});

describe("RpcError", () => {
  it("keeps the server's flag and details next to the existing boolean", () => {
    const details = { reason: "run_in_progress" };
    const flagged = rpc("FAILED_PRECONDITION", { retryable: true, details });
    expect(flagged.retryable).toBe(true);
    expect(flagged.retryableFlag).toBe(true);
    expect(flagged.details).toBe(details);
    const bare = rpc("UNAVAILABLE");
    expect(bare.retryable).toBe(false);
    expect(bare.retryableFlag).toBeUndefined();
    expect(bare.details).toBeUndefined();
    expect(bare.retryAfterMs).toBeUndefined();
  });

  it("keeps only a string code", () => {
    expect(fromJson('{"code":503,"message":"x"}').code).toBe("");
    expect(fromJson('{"code":null,"message":"x"}').code).toBe("");
    expect(fromJson('{"message":"x"}').code).toBe("");
    expect(fromJson('{"code":"NOT_FOUND","message":"x"}').code).toBe("NOT_FOUND");
  });

  it("keeps only a real boolean flag", () => {
    for (const odd of ['"false"', '"true"', "1", "0", "null", "{}"]) {
      const error = fromJson(`{"code":"UNAVAILABLE","message":"x","retryable":${odd}}`);
      expect(error.retryableFlag).toBeUndefined();
      expect(error.retryable).toBe(false);
    }
    expect(fromJson('{"code":"UNAVAILABLE","message":"x","retryable":false}').retryableFlag).toBe(false);
    expect(fromJson('{"code":"UNAVAILABLE","message":"x","retryable":true}').retryable).toBe(true);
  });

  it("keeps only object details", () => {
    for (const odd of ['"reauthenticate"', "42", "true", "null"]) {
      expect(fromJson(`{"code":"UNAUTHORIZED","message":"x","details":${odd}}`).details).toBeUndefined();
    }
    expect(fromJson('{"code":"UNAUTHORIZED","message":"x","details":{"remediation":null}}').details).toEqual({
      remediation: null,
    });
  });

  it("keeps a message only when it is a string", () => {
    expect(fromJson('{"code":"X","message":{"text":"boom"}}').message).toBe("");
    expect(fromJson('{"code":"X","message":"boom"}').message).toBe("boom");
  });

  it("carries a valid retryAfterMs and drops a malformed one", () => {
    expect(new RpcError({ code: "RATE_LIMITED", message: "slow down", retryable: true, retryAfterMs: 1500 }).retryAfterMs).toBe(1500);
    expect(fromJson('{"code":"RATE_LIMITED","message":"x","retryAfterMs":0}').retryAfterMs).toBe(0);
    for (const odd of ['"1500"', "-1", "null", "1e999", "{}"]) {
      expect(fromJson(`{"code":"RATE_LIMITED","message":"x","retryAfterMs":${odd}}`).retryAfterMs).toBeUndefined();
    }
  });

  it("serialises the wire shape, leaving out a flag the error never carried", () => {
    expect(JSON.parse(JSON.stringify(rpc("UNAVAILABLE")))).toEqual({ code: "UNAVAILABLE", message: "UNAVAILABLE" });
    const full = new RpcError({
      code: "RATE_LIMITED",
      message: "slow down",
      retryable: false,
      retryAfterMs: 1500,
      details: { scope: "user" },
    });
    expect(full.toJSON()).toEqual({
      code: "RATE_LIMITED",
      message: "slow down",
      retryable: false,
      retryAfterMs: 1500,
      details: { scope: "user" },
    });
  });
});
