import { RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { BffClient } from "./bff-client";
import { BffTransport, type WorkspaceSource } from "./bff-transport";

/**
 * The web transport hands relay answers to `@dewee/core` `client-relay` and delivers what it
 * returns. These cases follow a turn and a refusal end to end, so a change to the shared
 * mapping shows up on the web too.
 */

const openWorkspace: WorkspaceSource = { workspaceId: () => "ws_1", getSession: () => ({ status: "signed-in" }) };

const sse = (frames: [string, unknown][]) =>
  new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function transport(answer: (path: string) => Response) {
  const paths: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    paths.push(String(input));
    return answer(String(input));
  };
  return { transport: new BffTransport(new BffClient({ fetch }), openWorkspace), paths };
}

const STREAM = "/bff/api/workspaces/ws_1/chat/stream";

/** Sends one message and collects its `agent` events up to the run's final one. */
async function follow(frames: [string, unknown][]) {
  const { transport: t, paths } = transport(() => sse(frames));
  const events: Record<string, unknown>[] = [];
  t.subscribe("agent", (e) => events.push(e as Record<string, unknown>));
  await t.request("chat.send", { agentId: "super-agent", sessionKey: "k", message: "Hi" });
  // The stream is read after the send resolves.
  await vi.waitFor(() => expect(String(events.at(-1)?.type)).toMatch(/^run\.(completed|failed|cancelled)$/));
  expect(paths).toEqual([STREAM]);
  return events;
}

describe("web relay wiring", () => {
  it("delivers each frame's text in the conversation the run names", async () => {
    const events = await follow([
      ["chat.started", { run_id: "r1", session_key: "k2" }],
      ["message.delta", { delta: "Hel" }],
      ["message.completed", { message: { content: "Hello" } }],
    ]);
    expect(events).toEqual([
      { runId: "r1", agentId: "super-agent", sessionKey: "k2", type: "run.started" },
      { runId: "r1", agentId: "super-agent", sessionKey: "k2", type: "chunk", payload: { content: "Hel" } },
      { runId: "r1", agentId: "super-agent", sessionKey: "k2", type: "run.completed", payload: { content: "Hello" } },
    ]);
  });

  it("ends a stopped run as cancelled, not as an interrupted answer", async () => {
    const events = await follow([
      ["chat.started", { run_id: "r1" }],
      ["chat.stopped", {}],
    ]);
    expect(events.map((e) => e.type)).toEqual(["run.started", "run.cancelled"]);
  });

  it("refuses a send whose first frame is an error, with the relay's code and wait", async () => {
    const { transport: t, paths } = transport(() =>
      sse([["chat.error", { code: "rate_limited", message: "Slow down", retry_after_seconds: 3, recovery_action: "wait" }]]),
    );
    const err = await t.request("chat.send", { agentId: "super-agent", sessionKey: "k", message: "Hi" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({
      code: "RATE_LIMITED",
      message: "Slow down",
      details: { relayCode: "rate_limited", recoveryAction: "wait" },
      retryAfterMs: 3000,
    });
    expect(paths).toEqual([STREAM]);
  });

  it("refuses a history position it never handed out before reading the workspace", async () => {
    const reads: string[] = [];
    const source: WorkspaceSource = {
      workspaceId: () => null,
      getSession: () => ({ status: "signed-in" }),
      ensureWorkspace: async () => {
        reads.push("workspace");
        return "ws_1";
      },
    };
    const t = new BffTransport(new BffClient({ fetch: async () => Response.json({}) }), source);
    for (const position of [{ before: "x" }, { since: "-1" }]) {
      const err = await t.request("chat.history", { sessionKey: "k", ...position }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(reads).toEqual([]);
  });
});
