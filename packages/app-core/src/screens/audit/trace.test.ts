import { describe, expect, it } from "vitest";
import { formatDuration, parseTraceDetail, spanKeys, traceIdOf } from "./trace";

const ID = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const span = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "tool",
  name: id,
  status: "completed",
  startedAt: "2026-12-12T09:16:02Z",
  durationMs: 10,
  ...extra,
});

describe("trace model", () => {
  it("takes only a bare UUID as a trace id, in lower case", () => {
    expect(traceIdOf(ID.toUpperCase())).toBe(ID);
    for (const bad of [undefined, "", ` ${ID}`, `${ID} `, `﻿${ID}`, `${ID}\n`, `${ID}x`, `tr_${ID}`, "tr_8f2a"])
      expect(traceIdOf(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("reads the trace it was asked for, keeping a zero and leaving out what was not sent", () => {
    const trace = parseTraceDetail(
      { trace: { id: ID.toUpperCase(), status: "completed", cost: 0, tokens: { input: 0, output: 4 }, durationMs: 0, spans: [] } },
      ID,
    );
    expect(trace).toEqual({ id: ID, status: "completed", cost: 0, tokens: { input: 0, output: 4 }, durationMs: 0, spans: [] });
    expect(trace.name).toBeUndefined();
    expect(trace.endedAt).toBeUndefined();
  });

  it("indents each step under the steps listed above it, ending the count at a missing parent or a loop", () => {
    const { spans } = parseTraceDetail(
      {
        trace: {
          id: ID,
          spans: [
            span("run"),
            span("tool", { parentId: "run" }),
            span("hook", { parentId: "tool", hook: { event: "pre_tool_use", decision: "deny" } }),
            span("orphan", { parentId: "gone" }),
            span("a", { parentId: "b" }),
            span("b", { parentId: "a" }),
          ],
        },
      },
      ID,
    );
    expect(spans.map((s) => [s.id, s.depth])).toEqual([
      ["run", 0],
      ["tool", 1],
      ["hook", 2],
      ["orphan", 0],
      ["a", 1],
      ["b", 1],
    ]);
    expect(spans[2]?.hook).toEqual({ event: "pre_tool_use", decision: "deny" });
  });

  it("drops an unreadable step but calls a list of only unreadable steps, another trace or no step list unreadable", () => {
    expect(parseTraceDetail({ trace: { id: ID, spans: [null, span("s1")] } }, ID).spans.map((s) => s.id)).toEqual(["s1"]);
    for (const raw of [
      {},
      { trace: { id: ID, spans: [null, null] } },
      { trace: { id: ID } },
      { trace: { id: "3c2b1a0f-8e7d-4c6b-9a5f-4e3d2c1b0a9f", spans: [] } },
      { trace: { id: "not-a-uuid", spans: [] } },
    ])
      expect(() => parseTraceDetail(raw, ID), JSON.stringify(raw)).toThrow();
  });

  it("keys steps by id with an occurrence count, so a repeated id still gets its own key", () => {
    const { spans } = parseTraceDetail({ trace: { id: ID, spans: [span("s1"), span("s1"), span("s2")] } }, ID);
    expect(spanKeys(spans)).toEqual(["s1#0", "s1#1", "s2#0"]);
  });

  it("formats a duration in milliseconds, seconds or minutes, choosing the unit after rounding", () => {
    expect(formatDuration(0, "en")).toBe("0 ms");
    expect(formatDuration(999.4, "en")).toBe("999 ms");
    expect(formatDuration(999.6, "en")).toBe("1 s");
    expect(formatDuration(59_940, "en")).toBe("59.9 s");
    expect(formatDuration(59_950, "en")).toBe("1 min 0 s");
    expect(formatDuration(59_999, "en")).toBe("1 min 0 s");
    expect(formatDuration(1_500, "en")).toBe("1.5 s");
    expect(formatDuration(125_000, "en")).toBe("2 min 5 s");
  });
});
