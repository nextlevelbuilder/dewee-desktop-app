import { type ClientMethod, createFixtureTransport, PROTOCOL_VERSION, RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import {
  type AppStatus,
  type AppStatusEvent,
  areaForMethod,
  clampRetryAfter,
  DEFAULT_RETRY_AFTER_MS,
  INITIAL_APP_STATUS,
  isReadMethod,
  RATE_LIMITED,
  rateLimitRemainingSeconds,
  reduceAppStatus,
  resetScopedStatus,
  setSideEffectHold,
  UNSUPPORTED_VERSION,
  WORKSPACE_UNCONFIRMED,
  withAppStatus,
} from "./app-status";

const run = (events: AppStatusEvent[], from: AppStatus = INITIAL_APP_STATUS) => events.reduce(reduceAppStatus, from);

describe("reduceAppStatus", () => {
  it("records an unsupported server version and clears it when supported", () => {
    const s = run([{ type: "server-version", server: "2", supported: false }]);
    expect(s.unsupported).toEqual({ client: String(PROTOCOL_VERSION), server: "2" });
    expect(run([{ type: "server-version", server: "3", supported: true }], s).unsupported).toBeNull();
  });

  it("counts a rate limit down and lifts it when the time elapses", () => {
    const s = run([{ type: "rate-limited", now: 1_000, retryAfterMs: 30_000, autoRetry: true }]);
    expect(s.rateLimit).toEqual({ until: 31_000, autoRetry: true });
    expect(rateLimitRemainingSeconds(s, 1_000)).toBe(30);
    expect(rateLimitRemainingSeconds(s, 29_500)).toBe(2);
    expect(run([{ type: "tick", now: 30_999 }], s).rateLimit).not.toBeNull();
    expect(run([{ type: "tick", now: 31_000 }], s).rateLimit).toBeNull();
  });

  it("keeps the later deadline and drops auto-retry when any limited request needs the user", () => {
    const s = run([
      { type: "rate-limited", now: 0, retryAfterMs: 20_000, autoRetry: true },
      { type: "rate-limited", now: 0, retryAfterMs: 5_000, autoRetry: false },
    ]);
    expect(s.rateLimit).toEqual({ until: 20_000, autoRetry: false });
  });

  it("bounds the retry hint", () => {
    expect(clampRetryAfter(undefined)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(clampRetryAfter(10)).toBe(1_000);
    expect(clampRetryAfter(Number.POSITIVE_INFINITY)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(clampRetryAfter(24 * 3_600_000)).toBe(600_000);
  });

  it("marks an area degraded with its last successful update, then recovers", () => {
    const s = run([
      { type: "request-ok", area: "chat", now: 5_000 },
      { type: "request-failed", area: "chat", transient: true },
      { type: "request-failed", area: "usage", transient: true },
    ]);
    expect(s.degraded).toEqual({ chat: { lastUpdate: 5_000 }, usage: { lastUpdate: null } });
    const recovered = run([{ type: "request-ok", area: "chat", now: 9_000 }], s);
    expect(recovered.degraded).toEqual({ usage: { lastUpdate: null } });
    expect(recovered.lastSuccess.chat).toBe(9_000);
  });

  it("clears workspace-scoped status on reset but keeps boot and protocol state", () => {
    const s = run([
      { type: "boot-pending" },
      { type: "server-version", server: "2", supported: false },
      { type: "rate-limited", now: 0, retryAfterMs: 5_000, autoRetry: true },
      { type: "request-ok", area: "chat", now: 1 },
      { type: "request-failed", area: "chat", transient: true },
      { type: "scope-reset" },
    ]);
    expect(s).toMatchObject({ boot: "pending", rateLimit: null, degraded: {}, lastSuccess: {} });
    expect(s.unsupported).not.toBeNull();
  });

  it("ignores permanent failures and times out only a pending boot", () => {
    expect(run([{ type: "request-failed", area: "chat", transient: false }]).degraded).toEqual({});
    expect(run([{ type: "boot-timeout" }]).boot).toBe("ready");
    expect(run([{ type: "boot-pending" }, { type: "boot-timeout" }]).boot).toBe("timeout");
  });
});

describe("method classification", () => {
  it("treats only side-effect-free methods as reads", () => {
    expect(isReadMethod("chat.history")).toBe(true);
    expect(isReadMethod("agents.list")).toBe(true);
    for (const m of ["chat.send", "chat.abort", "sessions.patch", "exec.approval.approve", "native_task.stop"] as ClientMethod[]) {
      expect(isReadMethod(m)).toBe(false);
    }
  });
  it("maps methods to human areas", () => {
    expect(areaForMethod("chat.send")).toBe("chat");
    expect(areaForMethod("exec.approval.list")).toBe("approvals");
    expect(areaForMethod("quota.usage")).toBe("usage");
  });
});

function harness(handler: (method: ClientMethod) => unknown, unsupported = false) {
  const events: AppStatusEvent[] = [];
  const calls: ClientMethod[] = [];
  const inner = createFixtureTransport({
    "chat.history": () => {
      calls.push("chat.history");
      return handler("chat.history");
    },
    "chat.send": () => {
      calls.push("chat.send");
      return handler("chat.send");
    },
  });
  const sleep = vi.fn(async () => {});
  const transport = withAppStatus(inner, {
    dispatch: (e) => events.push(e),
    getStatus: () => ({ unsupported: unsupported ? { client: "3", server: "2" } : null }),
    now: () => 1_000,
    sleep,
  });
  return { transport, events, calls, sleep };
}

const rateLimited = (extra: Record<string, unknown> = {}) =>
  Object.assign(new RpcError({ code: RATE_LIMITED, message: "slow down", ...extra }), { retryAfterMs: 2_000 });

describe("withAppStatus", () => {
  it("retries a rate-limited read after the server's delay", async () => {
    let n = 0;
    const h = harness(() => {
      n++;
      if (n === 1) throw rateLimited();
      return ["ok"];
    });
    await expect(h.transport.request("chat.history")).resolves.toEqual(["ok"]);
    expect(h.calls).toEqual(["chat.history", "chat.history"]);
    expect(h.sleep).toHaveBeenCalledWith(2_000);
    expect(h.events[0]).toEqual({ type: "rate-limited", now: 1_000, retryAfterMs: 2_000, autoRetry: true });
  });

  it("never replays a rate-limited side effect the server did not mark retryable", async () => {
    const h = harness(() => {
      throw rateLimited();
    });
    await expect(h.transport.request("chat.send")).rejects.toMatchObject({ code: RATE_LIMITED });
    expect(h.calls).toEqual(["chat.send"]);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.events[0]).toMatchObject({ type: "rate-limited", autoRetry: false });
  });

  it("retries a side effect only when the server marks it retryable, and gives up after two retries", async () => {
    const h = harness(() => {
      throw rateLimited({ retryable: true });
    });
    await expect(h.transport.request("chat.send")).rejects.toMatchObject({ code: RATE_LIMITED });
    expect(h.calls).toEqual(["chat.send", "chat.send", "chat.send"]);
    // Only the attempts that are followed by a retry may say so; the last one hands back to the user.
    expect(h.events.map((e) => e.type === "rate-limited" && e.autoRetry)).toEqual([true, true, false]);
  });

  it("drops outcomes of requests started before the workspace changed", async () => {
    let fail: (e: unknown) => void = () => {};
    const h = harness(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const pending = h.transport.request("chat.history");
    resetScopedStatus();
    fail(new RpcError({ code: "TIMEOUT", message: "timeout", retryable: true }));
    await expect(pending).rejects.toBeInstanceOf(RpcError);
    expect(h.events).toEqual([]);
  });

  it("stops retrying a rate-limited read once the workspace changed", async () => {
    const h = harness(() => {
      throw rateLimited();
    });
    h.sleep.mockImplementationOnce(async () => resetScopedStatus());
    await expect(h.transport.request("chat.history")).rejects.toMatchObject({ code: RATE_LIMITED });
    expect(h.calls).toEqual(["chat.history"]);
  });

  it("refuses every request locally once the server is unsupported", async () => {
    const h = harness(() => "never", true);
    await expect(h.transport.request("chat.history")).rejects.toMatchObject({ code: UNSUPPORTED_VERSION });
    expect(h.calls).toEqual([]);
  });

  it("reports an unsupported-version error and transient failures", async () => {
    const unsupported = harness(() => {
      throw new RpcError({ code: UNSUPPORTED_VERSION, message: "old client" });
    });
    await expect(unsupported.transport.request("chat.history")).rejects.toBeInstanceOf(RpcError);
    expect(unsupported.events).toEqual([{ type: "server-version", server: null, supported: false }]);

    const flaky = harness(() => {
      throw new RpcError({ code: "TIMEOUT", message: "timeout", retryable: true });
    });
    await expect(flaky.transport.request("chat.history")).rejects.toBeInstanceOf(RpcError);
    expect(flaky.events).toEqual([{ type: "request-failed", area: "chat", transient: true }]);
    expect(flaky.calls).toEqual(["chat.history"]);
  });

  it("records success per area and keeps the transport kind", async () => {
    const h = harness(() => []);
    await h.transport.request("chat.history");
    expect(h.events).toEqual([{ type: "request-ok", area: "chat", now: 1_000 }]);
    expect(h.transport.kind).toBe("fixture");
  });
});

describe("side-effect hold while the active workspace is unknown", () => {
  it("refuses side effects locally, lets reads through, and releases when lifted", async () => {
    const h = harness(() => ["ok"]);
    setSideEffectHold(true);
    try {
      await expect(h.transport.request("chat.send")).rejects.toMatchObject({ code: WORKSPACE_UNCONFIRMED });
      await expect(h.transport.request("chat.history")).resolves.toEqual(["ok"]);
      // Never sent, never reported as a failure of the area.
      expect(h.calls).toEqual(["chat.history"]);
      expect(h.events.filter((e) => e.type === "request-failed")).toEqual([]);
    } finally {
      setSideEffectHold(false);
    }
    await expect(h.transport.request("chat.send")).resolves.toEqual(["ok"]);
    expect(h.calls).toEqual(["chat.history", "chat.send"]);
  });
});
