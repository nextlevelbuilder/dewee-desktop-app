import { type ConnectionState, RpcError } from "@dewee/core";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { markPressed, readRequest, readRetry, refetchPressed } from "./read-retry";

const rpc = (code: string, retryable?: boolean, retryAfterMs?: number) => new RpcError({ code, message: "", retryable, retryAfterMs });
const queryKey = ["ws", "browser.device.list"];

function rule(connection: ConnectionState = "connected") {
  const queryClient = new QueryClient();
  return { queryClient, ...readRetry({ transport: { state: () => connection }, queryClient, queryKey }) };
}

describe("readRetry: when to retry automatically", () => {
  it("retries a retryable read once", () => {
    const { retry } = rule();
    expect(retry(0, rpc("UNAVAILABLE"))).toBe(true);
    expect(retry(0, rpc("INTERNAL"))).toBe(true);
    expect(retry(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(retry(1, rpc("UNAVAILABLE"))).toBe(false);
  });

  it("does not retry what retrying cannot fix", () => {
    const { retry } = rule();
    for (const err of [rpc("PERMISSION_DENIED"), rpc("NOT_FOUND"), rpc("INTERNAL", false), rpc("UNAVAILABLE", false)]) {
      expect(retry(0, err)).toBe(false);
    }
  });

  it("never retries an expired session, even when the server flags it retryable", () => {
    const { retry } = rule();
    expect(retry(0, rpc("IDENTITY_REQUIRED", true))).toBe(false);
    expect(retry(0, rpc("UNAUTHENTICATED", true))).toBe(false);
  });

  it("reads the connection when the failure is handled: an ambiguous code is an expiry once signed out", () => {
    // Flagged retryable: a denial on a live connection follows the server's flag...
    expect(rule("connected").retry(0, rpc("UNAUTHORIZED", true))).toBe(true);
    // ...but on a signed-out transport it is an expired session, which is never retried.
    expect(rule("signed-out").retry(0, rpc("UNAUTHORIZED", true))).toBe(false);
  });

  it("leaves a long server wait to the person, and sits through a short one", () => {
    const { retry } = rule();
    expect(retry(0, rpc("RATE_LIMITED", true, 5_000))).toBe(true);
    expect(retry(0, rpc("RATE_LIMITED", true, 30_000))).toBe(false);
  });

  it("does not retry a fetch that follows a failure with no data since: one click sends one request", () => {
    const { retry, queryClient } = rule();
    queryClient.setQueryData(queryKey, { devices: [] });
    const query = queryClient.getQueryCache().find({ queryKey });
    if (!query) throw new Error("query missing");
    // Data is newer than any failure: a failure now is a fresh one.
    expect(retry(0, rpc("UNAVAILABLE"))).toBe(true);
    // A failure settled after the data: the next fetch is a retry of it.
    query.setState({ ...query.state, errorUpdatedAt: query.state.dataUpdatedAt + 1 });
    expect(retry(0, rpc("UNAVAILABLE"))).toBe(false);
  });
});

describe("readRetry: how long to wait", () => {
  it("waits the longer of the server's wait and the default backoff", () => {
    const { retryDelay } = rule();
    expect(retryDelay(0, rpc("RATE_LIMITED", true, 2_500))).toBe(2_500);
    expect(retryDelay(0, rpc("RATE_LIMITED", true, 50))).toBe(1_000);
    expect(retryDelay(0, rpc("UNAVAILABLE"))).toBe(1_000);
    expect(retryDelay(1, rpc("UNAVAILABLE"))).toBe(2_000);
  });
});

describe("refetchPressed", () => {
  it("marks the refetch it starts as fresh, and drops the mark once it settles", async () => {
    const signal = new AbortController().signal;
    const queryKey = ["pressed-refetch"];
    let seen: unknown;
    await refetchPressed({ queryKey, refetch: () => (seen = readRequest({ signal, queryKey })) });
    expect(seen).toEqual({ signal, fresh: true });
    // A refetch that never read the mark leaves none behind.
    await refetchPressed({ queryKey, refetch: () => Promise.reject(new Error("not started")) }).catch(() => undefined);
    expect(readRequest({ signal, queryKey })).toEqual({ signal });
  });
});

describe("readRequest", () => {
  const signal = new AbortController().signal;

  it("hands the query's signal over, and asks for a fresh answer once after a press", () => {
    const queryKey = ["press", "once"];
    expect(readRequest({ signal, queryKey })).toEqual({ signal });
    markPressed(queryKey);
    expect(readRequest({ signal, queryKey })).toEqual({ signal, fresh: true });
    // The mark is used by the fetch it was meant for, never by the next one.
    expect(readRequest({ signal, queryKey })).toEqual({ signal });
  });

  it("marks only the pressed read, and can drop a mark its fetch never used", () => {
    const pressedKey = ["press", "a"];
    markPressed(pressedKey);
    expect(readRequest({ signal, queryKey: ["press", "b"] })).toEqual({ signal });
    const unmark = markPressed(["press", "c"]);
    unmark();
    expect(readRequest({ signal, queryKey: ["press", "c"] })).toEqual({ signal });
    expect(readRequest({ signal, queryKey: pressedKey })).toEqual({ signal, fresh: true });
  });
});
