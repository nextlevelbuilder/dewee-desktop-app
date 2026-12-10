import { classifyError, isNoAnswer, NoAnswerError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { BffClient } from "./bff-client";
import { BffTransport, type WorkspaceSource } from "./bff-transport";

/** A fetch stub that records each call's path and signal, answering with `answer`. */
function recordingFetch(answer: (path: string) => Response | Promise<Response>) {
  const calls: { path: string; signal: AbortSignal | null | undefined }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = String(input);
    calls.push({ path, signal: init?.signal });
    return answer(path);
  });
  return { fetch, calls };
}

const openWorkspace: WorkspaceSource = { workspaceId: () => "ws_1", getSession: () => ({ status: "signed-in" }) };

describe("a BFF request that gets no answer", () => {
  it.each([
    ["no network", new TypeError("Failed to fetch")],
    ["a deadline", new DOMException("The operation timed out.", "TimeoutError")],
  ])("%s is marked as no answer, and still reads as an unavailable server", async (_case, failure) => {
    const client = new BffClient({ fetch: () => Promise.reject(failure) });
    const err = await client.json("GET", "/bff/api/workspaces").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoAnswerError);
    expect(isNoAnswer(err)).toBe(true);
    expect(classifyError(err)).toMatchObject({ kind: "unavailable", code: "UNAVAILABLE", serverRetryable: false });
  });

  it("a caller's cancellation passes through as its AbortError, never as no answer", async () => {
    const abort = new DOMException("Aborted", "AbortError");
    const client = new BffClient({ fetch: () => Promise.reject(abort) });
    const err = await client.json("GET", "/bff/api/workspaces").catch((e: unknown) => e);
    expect(err).toBe(abort);
    expect(isNoAnswer(err)).toBe(false);
  });

  it("a server's error answer is not marked", async () => {
    const client = new BffClient({ fetch: async () => Response.json({ error: { code: "internal" } }, { status: 503 }) });
    const err = await client.json("GET", "/bff/api/workspaces").catch((e: unknown) => e);
    expect(classifyError(err).code).toBe("UNAVAILABLE");
    expect(isNoAnswer(err)).toBe(false);
  });
});

describe("BFF transport request options", () => {
  it("passes a read's signal to every fetch it makes", async () => {
    const { fetch, calls } = recordingFetch((path) =>
      Response.json(
        path.endsWith("/agents") ? { agents: [] } : path.includes("sessions") ? { sessions: [] } : { messages: [], next_cursor: "0" },
      ),
    );
    const transport = new BffTransport(new BffClient({ fetch }), openWorkspace);
    const signal = new AbortController().signal;
    await transport.request("agents.list", undefined, { signal });
    await transport.request("sessions.list", undefined, { signal });
    await transport.request("chat.history", { sessionKey: "s1" }, { signal });
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.signal).toBe(signal);
  });

  it("cancels a read's fetch when its signal aborts", async () => {
    let started: () => void = () => {};
    const fetching = new Promise<void>((resolve) => {
      started = resolve;
    });
    const client = new BffClient({
      fetch: (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          started();
        }),
    });
    const transport = new BffTransport(client, openWorkspace);
    const controller = new AbortController();
    const pending = transport.request("agents.list", undefined, { signal: controller.signal });
    await fetching;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never lets a caller's signal withdraw a message once sent", async () => {
    const { fetch, calls } = recordingFetch(
      () => new Response('event: chat.started\ndata: {"run_id":"r1"}\n\nevent: message.completed\ndata: {"message":{"content":"hi"}}\n\n'),
    );
    const transport = new BffTransport(new BffClient({ fetch }), openWorkspace);
    const caller = new AbortController();
    await transport.request("chat.send", { agentId: "a1", sessionKey: "s1", message: "hello" }, { signal: caller.signal });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).not.toBe(caller.signal);
  });

  it("asks for a fresh workspace read only when the request is fresh", async () => {
    const ensureWorkspace = vi.fn(async () => "ws_1");
    const { fetch } = recordingFetch(() => Response.json({ agents: [] }));
    const transport = new BffTransport(new BffClient({ fetch }), {
      workspaceId: () => null,
      getSession: () => ({ status: "signed-in" }),
      ensureWorkspace,
    });
    await transport.request("agents.list");
    await transport.request("agents.list", undefined, { fresh: true });
    expect(ensureWorkspace.mock.calls).toEqual([[false], [true]]);
  });
});
