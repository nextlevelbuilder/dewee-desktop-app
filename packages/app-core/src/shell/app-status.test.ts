import {
  type ClientMethod,
  createFixtureTransport,
  isNoAnswer,
  NoAnswerError,
  PROTOCOL_VERSION,
  type RequestOptions,
  RpcError,
} from "@dewee/core";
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
    expect(isReadMethod("devices.grants.list")).toBe(true);
    expect(isReadMethod("knowledge.documents.list")).toBe(true);
    expect(isReadMethod("knowledge.documents.get")).toBe(true);
    // A read: it goes out while the workspace is being confirmed, and its wait is bounded.
    expect(isReadMethod("knowledge.documents.search")).toBe(true);
    expect(isReadMethod("search.query")).toBe(true);
    for (const m of [
      "activity.list",
      "connectors.list",
      "installed.list",
      "devboxes.list",
      "devboxes.tasks",
      "setup.actions.list",
    ] as const)
      expect(isReadMethod(m), m).toBe(true);
    for (const m of [
      "chat.send",
      "chat.abort",
      "sessions.patch",
      "exec.approval.approve",
      "native_task.stop",
      "devices.grants.revoke",
      "devices.revoke",
      // A side effect: held while the workspace is being confirmed.
      "connectors.reconnect",
      "setup.actions.respond",
      "devboxes.wake",
      "devboxes.sleep",
      "devboxes.stop",
      "agents.create",
      "agents.tools.write",
    ] as ClientMethod[]) {
      expect(isReadMethod(m)).toBe(false);
    }
  });
  it("maps methods to human areas", () => {
    expect(areaForMethod("chat.send")).toBe("chat");
    expect(areaForMethod("setup.actions.respond")).toBe("chat");
    expect(areaForMethod("devboxes.stop")).toBe(areaForMethod("devboxes.list"));
    expect(areaForMethod("exec.approval.list")).toBe("approvals");
    expect(areaForMethod("quota.usage")).toBe("usage");
    expect(areaForMethod("devices.grants.list")).toBe("devices");
    expect(areaForMethod("devices.grants.revoke")).toBe("devices");
    expect(areaForMethod("devices.revoke")).toBe("devices");
    expect(areaForMethod("devboxes.tasks")).toBe("devboxes");
    expect(areaForMethod("knowledge.documents.get")).toBe("knowledge");
    expect(areaForMethod("activity.list")).toBe("audit");
    expect(areaForMethod("connectors.list")).toBe("connectors");
    expect(areaForMethod("installed.list")).toBe("connectors");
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
    "knowledge.documents.search": () => {
      calls.push("knowledge.documents.search");
      return handler("knowledge.documents.search");
    },
    "search.query": () => {
      calls.push("search.query");
      return handler("search.query");
    },
    "connectors.reconnect": () => {
      calls.push("connectors.reconnect");
      return handler("connectors.reconnect");
    },
    "setup.actions.respond": () => {
      calls.push("setup.actions.respond");
      return handler("setup.actions.respond");
    },
    "devboxes.stop": () => {
      calls.push("devboxes.stop");
      return handler("devboxes.stop");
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

  it("tries a background read once and reports nothing about it but an incompatible server", async () => {
    for (const error of [rateLimited({ retryable: true }), new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true })]) {
      const h = harness(() => {
        throw error;
      });
      await expect(h.transport.request("chat.history", undefined, { background: true })).rejects.toBe(error);
      expect(h.calls).toEqual(["chat.history"]);
      expect(h.sleep).not.toHaveBeenCalled();
      expect(h.events).toEqual([]);
    }
    const ok = harness(() => ["ok"]);
    await expect(ok.transport.request("chat.history", undefined, { background: true })).resolves.toEqual(["ok"]);
    expect(ok.events).toEqual([]);
    const old = harness(() => {
      throw new RpcError({ code: UNSUPPORTED_VERSION, message: "old" });
    });
    await expect(old.transport.request("chat.history", undefined, { background: true })).rejects.toMatchObject({
      code: UNSUPPORTED_VERSION,
    });
    expect(old.events).toEqual([{ type: "server-version", server: null, supported: false }]);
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

  it("never sends a rate-limited Knowledge search again by itself, even when the failure says it may be", async () => {
    for (const error of [rateLimited(), rateLimited({ retryable: true })]) {
      const h = harness(() => {
        throw error;
      });
      await expect(h.transport.request("knowledge.documents.search", { query: "returns" })).rejects.toBe(error);
      expect(h.calls).toEqual(["knowledge.documents.search"]);
      expect(h.sleep).not.toHaveBeenCalled();
      // The banner does not promise a retry that will not come.
      expect(h.events[0]).toMatchObject({ type: "rate-limited", autoRetry: false });
    }
  });

  it("never sends a failed workspace search again by itself, whatever the failure says", async () => {
    for (const error of [rateLimited(), rateLimited({ retryable: true })]) {
      const h = harness(() => {
        throw error;
      });
      await expect(h.transport.request("search.query", { q: "returns" })).rejects.toBe(error);
      expect(h.calls).toEqual(["search.query"]);
      expect(h.sleep).not.toHaveBeenCalled();
      expect(h.events[0]).toMatchObject({ type: "rate-limited", autoRetry: false });
    }
  });

  it("never sends a rate-limited connector reconnect again by itself, even when the desktop host marks it retryable", async () => {
    for (const error of [rateLimited(), rateLimited({ retryable: true })]) {
      const h = harness(() => {
        throw error;
      });
      const params = { connectorId: "mcp_6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b", idempotencyKey: "7c9e6679-7425-40de-944b-e07fc1f90ae7" };
      await expect(h.transport.request("connectors.reconnect", params)).rejects.toBe(error);
      expect(h.calls).toEqual(["connectors.reconnect"]);
      expect(h.sleep).not.toHaveBeenCalled();
      expect(h.events[0]).toMatchObject({ type: "rate-limited", autoRetry: false });
    }
  });

  it("never sends a rate-limited setup answer again by itself, whatever the failure says", async () => {
    const error = rateLimited({ retryable: true });
    const h = harness(() => {
      throw error;
    });
    const params = { actionId: "00000000-0000-4000-8000-0000000000a1", response: { selected: ["friendly"] } };
    await expect(h.transport.request("setup.actions.respond", params)).rejects.toBe(error);
    expect(h.calls).toEqual(["setup.actions.respond"]);
    expect(h.events[0]).toMatchObject({ type: "rate-limited", autoRetry: false });
  });

  it("never sends a rate-limited DevBox stop again by itself, whatever the failure says", async () => {
    const error = rateLimited({ retryable: true });
    const h = harness(() => {
      throw error;
    });
    await expect(h.transport.request("devboxes.stop", { devboxId: "b1", revision: "r1" })).rejects.toBe(error);
    expect(h.calls).toEqual(["devboxes.stop"]);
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

describe("withAppStatus read deadline and cancellation", () => {
  /** A transport whose handlers record the options of every request; `answer` decides each reply. */
  function deadlineHarness(answer: (method: string, n: number) => unknown, extra: { sleep?: (ms: number) => Promise<void> } = {}) {
    const seen: { method: string; options: RequestOptions }[] = [];
    const handle = (method: ClientMethod) => (_params: unknown, _emit: unknown, options?: RequestOptions) => {
      seen.push({ method, options: options ?? {} });
      return answer(method, seen.filter((s) => s.method === method).length);
    };
    const events: AppStatusEvent[] = [];
    const inner = createFixtureTransport({ "agents.list": handle("agents.list"), "chat.send": handle("chat.send") });
    const transport = withAppStatus(inner, {
      dispatch: (e) => events.push(e),
      getStatus: () => ({ unsupported: null }),
      now: () => 1_000,
      sleep: extra.sleep ?? (async () => {}),
      readTimeoutMs: 40,
    });
    return { transport, seen, events };
  }
  const never = () => new Promise(() => {});

  it("gives up on a read that never answers, cancels it and says no answer came", async () => {
    const h = deadlineHarness(never);
    const err = await h.transport.request("agents.list").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoAnswerError);
    expect(isNoAnswer(err)).toBe(true);
    expect(h.seen[0]?.options.signal?.aborted).toBe(true);
    expect(h.events).toEqual([{ type: "request-failed", area: "agents", transient: false }]);
  });

  it("answers a read that replies in time, with its request left alone", async () => {
    const h = deadlineHarness(() => ({ agents: [] }));
    await expect(h.transport.request("agents.list")).resolves.toEqual({ agents: [] });
    expect(h.seen[0]?.options.signal?.aborted).toBe(false);
  });

  it("gives each attempt its own deadline, so a rate-limited read is retried rather than reported as no answer", async () => {
    let slept = 0;
    const h = deadlineHarness(
      (_m, n) => {
        if (n === 1) throw rateLimited();
        return new Promise((resolve) => setTimeout(() => resolve({ agents: [] }), 30));
      },
      // The wait is longer than one deadline: a deadline for the whole call would fire during it.
      {
        sleep: (ms) => {
          slept = ms;
          return new Promise((resolve) => setTimeout(resolve, 60));
        },
      },
    );
    await expect(h.transport.request("agents.list")).resolves.toEqual({ agents: [] });
    expect(slept).toBe(2_000);
    expect(h.seen).toHaveLength(2);
  });

  it("cancels a read when its caller does, without reporting a failure", async () => {
    const h = deadlineHarness(never);
    const caller = new AbortController();
    const pending = h.transport.request("agents.list", undefined, { signal: caller.signal });
    await vi.waitFor(() => expect(h.seen).toHaveLength(1));
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(h.seen[0]?.options.signal?.aborted).toBe(true);
    expect(h.events).toEqual([]);
  });

  it("stops a rate-limit wait when its caller cancels, and asks nothing more", async () => {
    const h = deadlineHarness(
      () => {
        throw rateLimited();
      },
      { sleep: () => new Promise(() => {}) },
    );
    const caller = new AbortController();
    const pending = h.transport.request("agents.list", undefined, { signal: caller.signal });
    await vi.waitFor(() => expect(h.events.some((e) => e.type === "rate-limited")).toBe(true));
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(h.seen).toHaveLength(1);
  });

  it("passes a read's fresh flag through", async () => {
    const h = deadlineHarness(() => ({ agents: [] }));
    await h.transport.request("agents.list", undefined, { fresh: true });
    expect(h.seen[0]?.options.fresh).toBe(true);
  });

  it("gives a side effect no deadline and no signal of its own: once sent it is not withdrawn", async () => {
    let answer: (v: unknown) => void = () => {};
    const h = deadlineHarness(() => new Promise((resolve) => (answer = resolve)));
    const pending = h.transport.request("chat.send", { message: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.seen[0]?.options).toEqual({});
    answer({ runId: "r1" });
    await expect(pending).resolves.toEqual({ runId: "r1" });
  });
});
