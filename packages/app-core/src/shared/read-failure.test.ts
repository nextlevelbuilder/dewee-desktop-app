import { NoAnswerError, RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { PayloadShapeError } from "../features/agents/payload";
import { DeviceListError } from "../features/sharing/devices";
import { readFailure } from "./read-failure";

const rpc = (code: string, retryable?: boolean, retryAfterMs?: number) => new RpcError({ code, message: "", retryable, retryAfterMs });

describe("readFailure", () => {
  const live = (err: unknown) => readFailure(err, "connected");

  it("explains every shared kind, plus a reply this client cannot read", () => {
    expect(live(rpc("UNAUTHENTICATED"))).toEqual({ kind: "signed-out", retryable: false });
    expect(live(rpc("PERMISSION_DENIED"))).toEqual({ kind: "denied", retryable: false });
    expect(live(rpc("TENANT_ACCESS_REVOKED"))).toEqual({ kind: "not-member", retryable: false });
    expect(live(rpc("NOT_FOUND"))).toEqual({ kind: "not-found", retryable: false });
    expect(live(rpc("NOT_IMPLEMENTED"))).toEqual({ kind: "unsupported", retryable: false });
    expect(live(rpc("INVALID_REQUEST"))).toEqual({ kind: "invalid", retryable: false });
    expect(live(rpc("RATE_LIMITED", true, 2000))).toEqual({ kind: "rate-limited", retryable: true, retryAfterMs: 2000 });
    expect(live(rpc("UNAVAILABLE", true))).toEqual({ kind: "unavailable", retryable: true });
    // A server-side failure of a read is worth one more try; an explicit "no" stays final.
    expect(live(rpc("INTERNAL"))).toEqual({ kind: "unknown", retryable: true });
    expect(live(rpc("INTERNAL", false))).toEqual({ kind: "unknown", retryable: false });
    expect(live(new PayloadShapeError("agents.list"))).toEqual({ kind: "unreadable", retryable: false });
    expect(live(new DeviceListError("No readable device"))).toEqual({ kind: "unreadable", retryable: false });
  });

  it("follows the Gateway where the old lane mapping disagreed", () => {
    // The Gateway's real denial code used to fall through to a generic error.
    expect(live(rpc("UNAUTHORIZED"))).toEqual({ kind: "denied", retryable: false });
    // Not a Gateway code, so no longer read as a denial.
    expect(live(rpc("FORBIDDEN"))).toEqual({ kind: "unknown", retryable: false });
    // An unknown method is unsupported, not unavailable.
    expect(live(rpc("METHOD_NOT_FOUND"))).toEqual({ kind: "unsupported", retryable: false });
    // An unflagged UNAVAILABLE is unavailable and worth reading again.
    expect(live(rpc("UNAVAILABLE"))).toEqual({ kind: "unavailable", retryable: true });
    // An explicit "retrying will not help" still wins, as sent by the demo fixture transport.
    expect(live(rpc("UNAVAILABLE", false))).toEqual({ kind: "unavailable", retryable: false });
  });

  it("reads an ambiguous denial on a signed-out transport as signed out", () => {
    expect(readFailure(rpc("UNAUTHORIZED"), "signed-out").kind).toBe("signed-out");
    expect(readFailure(rpc("TENANT_ACCESS_REVOKED"), "signed-out").kind).toBe("signed-out");
    expect(readFailure(rpc("PERMISSION_DENIED"), "signed-out").kind).toBe("denied");
  });

  it("retries a read only when it can help", () => {
    // No server answer at all: asking again is harmless for a read.
    expect(live(new TypeError("Failed to fetch"))).toEqual({ kind: "unknown", retryable: true, noAnswer: true });
    // A transport's no-answer mark keeps its code, and still says no answer came.
    expect(live(new NoAnswerError())).toEqual({ kind: "unavailable", retryable: true, noAnswer: true });
    expect(live(new NoAnswerError({ code: "", message: "host gone" }))).toEqual({ kind: "unknown", retryable: true, noAnswer: true });
    // The same code as a server's own answer is not one.
    expect(live(rpc("UNAVAILABLE"))).toEqual({ kind: "unavailable", retryable: true });
    // A server answer with no known meaning is retried only when the server says so, and it did answer.
    expect(live(rpc("INTERNAL", true))).toEqual({ kind: "unknown", retryable: true });
    expect(live(rpc("CHALLENGE_REQUIRED", true)).retryable).toBe(false);
    // A server wait is kept only when retrying is offered at all.
    expect(live(rpc("PERMISSION_DENIED", false, 5000))).toEqual({ kind: "denied", retryable: false });
  });
});
