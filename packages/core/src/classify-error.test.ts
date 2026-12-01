import { describe, expect, it } from "vitest";
import { classifyError, type ErrorKind } from "./classify-error";
import { createFixtureTransport } from "./fixture-transport";
import { createSignedOutTransport } from "./signed-out-transport";
import { RpcError } from "./transport";

const rpc = (code: string, extra: { retryable?: boolean; details?: unknown } = {}) => new RpcError({ code, message: code, ...extra });

/**
 * Every code the Gateway RPC layer sends today, the rest of the Gateway's shared catalog,
 * the client's own UNAUTHENTICATED and the proposed METHOD_NOT_FOUND.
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
  ["INTERNAL", "unknown", false],
  ["ALREADY_EXISTS", "unknown", false],
  ["VERSION_CONFLICT", "unknown", false],
  ["SESSION_CONFLICT", "unknown", false],
  ["FAILED_PRECONDITION", "unknown", false],
  ["NOT_LINKED", "unknown", false],
  ["IDEMPOTENCY_IN_PROGRESS", "unknown", false],
  ["CHALLENGE_REQUIRED", "unknown", false],
];

describe("classifyError: Gateway codes", () => {
  it.each(EXPECTED)("%s is %s (retryable %s without a server flag)", (code, kind, retryable) => {
    expect(classifyError(rpc(code))).toEqual({ kind, retryable, code });
  });

  it("classifies the signed-out transport's own rejection as signed-out", async () => {
    const error = await createSignedOutTransport("desktop")
      .request("agents.list")
      .catch((e: unknown) => e);
    expect(classifyError(error)).toEqual({ kind: "signed-out", retryable: false, code: "UNAUTHENTICATED" });
  });

  it("does not offer a retry for a method demo mode does not serve", async () => {
    const error = await createFixtureTransport({})
      .request("usage.summary")
      .catch((e: unknown) => e);
    expect(classifyError(error)).toEqual({ kind: "unavailable", retryable: false, code: "UNAVAILABLE" });
  });

  it("is case-sensitive and ignores prototype keys", () => {
    expect(classifyError(rpc("not_found")).kind).toBe("unknown");
    expect(classifyError(rpc("constructor")).kind).toBe("unknown");
    expect(classifyError({ code: "__proto__" }).kind).toBe("unknown");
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

describe("classifyError: retryable precedence", () => {
  it("uses the kind's default when the server sent no flag", () => {
    expect(classifyError(rpc("UNAVAILABLE")).retryable).toBe(true);
    expect(classifyError(rpc("PERMISSION_DENIED")).retryable).toBe(false);
  });

  it("lets an explicit server false override a retryable kind", () => {
    expect(classifyError(rpc("UNAVAILABLE", { retryable: false }))).toEqual({
      kind: "unavailable",
      retryable: false,
      code: "UNAVAILABLE",
    });
    expect(classifyError({ code: "RATE_LIMITED", retryable: false }).retryable).toBe(false);
  });

  it("lets an explicit server true override a non-retryable kind", () => {
    // A busy session arrives as FAILED_PRECONDITION with retryable: true.
    expect(classifyError(rpc("FAILED_PRECONDITION", { retryable: true }))).toEqual({
      kind: "unknown",
      retryable: true,
      code: "FAILED_PRECONDITION",
    });
    expect(classifyError(rpc("INVALID_REQUEST", { retryable: true })).retryable).toBe(true);
  });

  it("takes an unknown code's retryable value from the server flag only", () => {
    expect(classifyError(rpc("SOMETHING_NEW"))).toEqual({ kind: "unknown", retryable: false, code: "SOMETHING_NEW" });
    expect(classifyError(rpc("SOMETHING_NEW", { retryable: true }))).toEqual({
      kind: "unknown",
      retryable: true,
      code: "SOMETHING_NEW",
    });
  });

  it("ignores a retryable value that is not a boolean", () => {
    expect(classifyError({ code: "UNAVAILABLE", retryable: "no" }).retryable).toBe(true);
    expect(classifyError({ code: "SOMETHING_NEW", retryable: 1 }).retryable).toBe(false);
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
    expect(classifyError(error)).toEqual({ kind: "unknown", retryable: false });
  });

  it("classifies a plain object with a Gateway code like an RpcError", () => {
    expect(classifyError({ code: "NOT_FOUND" })).toEqual({ kind: "not-found", retryable: false, code: "NOT_FOUND" });
    expect(classifyError({ code: "RATE_LIMITED", retryable: true, retryAfterMs: 1000 })).toEqual({
      kind: "rate-limited",
      retryable: true,
      code: "RATE_LIMITED",
    });
  });

  it("honours an explicit server true even when the shape has no code", () => {
    expect(classifyError({ retryable: true })).toEqual({ kind: "unknown", retryable: true });
  });

  it("treats an RpcError with an empty code as having none", () => {
    expect(classifyError(rpc(""))).toEqual({ kind: "unknown", retryable: false });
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
  });
});
