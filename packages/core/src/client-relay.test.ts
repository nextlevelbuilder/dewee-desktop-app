import { describe, expect, it } from "vitest";
import { classifyError } from "./classify-error";
import {
  ACTIVITY_PAGE,
  activityQuery,
  activitySearch,
  agentNamesById,
  CONNECTOR_ID,
  chatErrorShape,
  currentMonthUsageQuery,
  HISTORY_PAST_END,
  installedKindOf,
  KNOWLEDGE_PAGE,
  knowledgeDocumentIdOf,
  knowledgeDocumentsQuery,
  knowledgeDocumentsSearch,
  knowledgeSearchOf,
  lastMonthUsageRange,
  mapActivityPage,
  mapAgents,
  mapConnectors,
  mapHistory,
  mapInstalled,
  mapKnowledgeDocumentDetail,
  mapKnowledgeDocumentsPage,
  mapKnowledgeSearch,
  mapSessions,
  mapSessionsPage,
  mapTraceDetail,
  mapUsageCaps,
  mapUsageSummary,
  type RelayTurn,
  readHistory,
  readUsageSummary,
  relayFrame,
  relayPosition,
  TERMINAL_FRAMES,
  TRACE_ID,
  takeFrame,
  toAgentEvent,
  traceIdOf,
  UNATTRIBUTED_USAGE,
  USAGE_MAX_DAYS,
  usageDaysRange,
  usageDaysRefusal,
  usageSummaryQuery,
} from "./client-relay";
import { isSessionKey, SESSION_KEY_MAX, sessionKeySegment } from "./session-key";
import { clientReasonOf, RpcError } from "./transport";

const turn = (): RelayTurn => ({ agentId: "lan-bot", sessionKey: "s1", runId: "r1" });
const base = { runId: "r1", agentId: "lan-bot", sessionKey: "s1" };

describe("relay stream frames", () => {
  it.each([
    ["chat.started", { run_id: "r9" }, { ...base, type: "run.started", runId: "r9" }],
    ["message.delta", { delta: "Xin " }, { ...base, type: "chunk", payload: { content: "Xin " } }],
    ["message.delta", {}, { ...base, type: "chunk", payload: { content: "" } }],
    ["thinking.delta", { delta: "hmm" }, { ...base, type: "thinking" }],
    ["reasoning.activity", {}, { ...base, type: "activity" }],
    [
      "tool.call.started",
      { tool_call: { id: "t1", name: "search" } },
      { ...base, type: "tool.call", payload: { id: "t1", name: "search" } },
    ],
    [
      "tool.call.completed",
      { tool_call: { id: "t1", name: "search" } },
      { ...base, type: "tool.result", payload: { id: "t1", name: "search" } },
    ],
    [
      "tool.call.completed",
      { tool_call: { id: "t1", name: "search" }, ui_action: { schema: "dewee.ui-action.v1" } },
      { ...base, type: "tool.result", payload: { id: "t1", name: "search", ui_action: { schema: "dewee.ui-action.v1" } } },
    ],
    [
      "tool.call.completed",
      { tool_call: { id: "t1", name: "search" }, ui_action: "not a card" },
      { ...base, type: "tool.result", payload: { id: "t1", name: "search" } },
    ],
    [
      "tool.call.error",
      { tool_call: { id: "t1", name: "search" } },
      { ...base, type: "tool.result", payload: { id: "t1", name: "search" } },
    ],
    ["message.completed", { message: { content: "Xin chào" } }, { ...base, type: "run.completed", payload: { content: "Xin chào" } }],
    [
      "chat.error",
      { code: "agent_failed", message: "Failed." },
      { ...base, type: "run.failed", payload: { message: "Failed.", code: "agent_failed" } },
    ],
    ["chat.stopped", {}, { ...base, type: "run.cancelled" }],
  ])("turns %s into the agent event the screens follow", (event, data, expected) => {
    expect(toAgentEvent({ event, data }, turn())).toEqual(expected);
  });

  it("ignores frames the screens do not follow", () => {
    expect(toAgentEvent({ event: "chat.heartbeat", data: {} }, turn())).toBeNull();
  });

  const TOKEN = "a_B-9.1767225600.0b7c1f0e-7f4a";

  it("keeps the files a completed run delivered, by name and a token-free path, in today's shape and the structured one", () => {
    const today = {
      message: { content: `Done: [report](/v1/files/app/ws/report.pdf?ft=${TOKEN})` },
      media: [
        { path: `/v1/files/app/ws/q3 final.pdf?ft=${TOKEN}`, content_type: "application/pdf", size: 10 },
        { path: `/v1/files/app/ws/shot.png?ft=${TOKEN}`, content_type: "image/png" },
      ],
    };
    const event = toAgentEvent({ event: "message.completed", data: today }, turn());
    expect(event?.payload).toEqual({
      content: "Done: [report](/v1/files/app/ws/report.pdf)",
      attachments: [
        { kind: "document", name: "q3 final.pdf", mimeType: "application/pdf", path: "/v1/files/app/ws/q3%20final.pdf" },
        { kind: "image", name: "shot.png", mimeType: "image/png", path: "/v1/files/app/ws/shot.png" },
      ],
    });
    const structured = {
      message: { content: "Done" },
      media: [{ path: "/v1/files/app/ws/q3%20final.pdf", filename: "Q3 final.pdf", mime_type: "application/pdf", kind: "document" }],
    };
    expect(toAgentEvent({ event: "message.completed", data: structured }, turn())?.payload).toEqual({
      content: "Done",
      attachments: [{ kind: "document", name: "Q3 final.pdf", mimeType: "application/pdf", path: "/v1/files/app/ws/q3%20final.pdf" }],
    });
    // The list may also sit in the message.
    const inside = { message: { content: "", media: structured.media } };
    const fromInside = toAgentEvent({ event: "message.completed", data: inside }, turn())?.payload as { attachments?: unknown[] };
    expect(fromInside.attachments).toHaveLength(1);
  });

  it("keeps a delivered file it cannot open by name only, and drops anything that is no file", () => {
    const data = {
      message: { content: "" },
      media: [
        { path: "/v1/media/ws/a.png?ft=x", content_type: "image/png" },
        { path: "https://evil.example/v1/files/a.pdf", content_type: "application/pdf" },
        { path: "/v1/files/a/../b.pdf" },
        { path: "/v1/files/a%2Fb.pdf" },
        "not a file",
      ],
    };
    const payload = toAgentEvent({ event: "message.completed", data }, turn())?.payload as { attachments: Record<string, unknown>[] };
    // Kept by name where a type says what it is; with neither a type nor a path it opens by, it is no file to show.
    expect(payload.attachments).toEqual([
      { kind: "image", name: "a.png", mimeType: "image/png" },
      { kind: "document", name: "a.pdf", mimeType: "application/pdf" },
    ]);
    expect(JSON.stringify(payload)).not.toContain("ft=");
  });

  it("never passes the server's file token on in any text it delivers", () => {
    const signed = `/v1/files/a.pdf?ft=${TOKEN}`;
    expect(toAgentEvent({ event: "message.delta", data: { delta: signed } }, turn())?.payload).toEqual({ content: "/v1/files/a.pdf" });
    const failed = toAgentEvent({ event: "chat.error", data: { code: "x", message: `bad ${signed}` } }, turn());
    expect(JSON.stringify(failed)).not.toContain("ft=");
    expect(chatErrorShape({ code: "x", message: `bad ${signed}` }).message).toBe("bad /v1/files/a.pdf");
    expect(mapHistory({ messages: [{ role: "assistant", content: signed }] }).messages[0]?.content).toBe("/v1/files/a.pdf");
  });

  it("ends a run on a completed message, an error or a stop, and on nothing else", () => {
    expect([...TERMINAL_FRAMES].sort()).toEqual(["chat.error", "chat.stopped", "message.completed"]);
    for (const event of ["chat.started", "message.delta", "tool.call.started"])
      expect(takeFrame({ event, data: {} }, turn()).ended).toBe(false);
    expect(takeFrame({ event: "chat.stopped", data: {} }, turn())).toEqual({ event: { ...base, type: "run.cancelled" }, ended: true });
  });

  it("names the run and the conversation from chat.started", () => {
    const ctx: RelayTurn = { agentId: "lan-bot", sessionKey: "s1" };
    takeFrame({ event: "chat.started", data: { run_id: "r2", session_key: "s1-renamed" } }, ctx);
    expect(ctx).toEqual({ agentId: "lan-bot", sessionKey: "s1-renamed", runId: "r2" });
    const next = takeFrame({ event: "message.delta", data: { delta: "x" } }, ctx).event;
    expect(next).toMatchObject({ runId: "r2", sessionKey: "s1-renamed" });

    // A start without names keeps what the turn already had.
    takeFrame({ event: "chat.started", data: {} }, ctx);
    expect(ctx).toEqual({ agentId: "lan-bot", sessionKey: "s1-renamed", runId: "r2" });
  });

  it("takes only frames with JSON object data", () => {
    expect(relayFrame({ event: "chat.started", data: { run_id: "r1" } })).toEqual({ event: "chat.started", data: { run_id: "r1" } });
    for (const bad of [null, "x", { event: 1, data: {} }, { event: "x", data: null }, { event: "x", data: [1] }])
      expect(relayFrame(bad)).toBeNull();
  });
});

describe("a refused turn", () => {
  it("is rate limited, with its wait, only for the rate_limited code", () => {
    expect(chatErrorShape({ code: "rate_limited", message: "Slow down.", retry_after_seconds: 7, recovery_action: "wait" })).toEqual({
      code: "RATE_LIMITED",
      message: "Slow down.",
      details: { relayCode: "rate_limited", recoveryAction: "wait" },
      retryAfterMs: 7000,
    });
    expect(chatErrorShape({ code: "rate_limited" }).retryAfterMs).toBeUndefined();
  });

  it("is unavailable for any other code, keeping the server's code for the screens", () => {
    const shape = chatErrorShape({ code: "agent_paused", message: "Paused." });
    expect(shape).toEqual({
      code: "UNAVAILABLE",
      message: "Paused.",
      details: { relayCode: "agent_paused", recoveryAction: "" },
      retryAfterMs: undefined,
    });
    expect(new RpcError(chatErrorShape({})).code).toBe("UNAVAILABLE");
  });
});

/**
 * The relay's history follow log: entries indexed from 0, a read of `[cursor, cursor + limit)`,
 * `next_cursor` at its end, and `reset` for a cursor past the end. `hidden` entries are server-written.
 */
function followLog(length: number, hidden: (i: number) => boolean = () => false) {
  const reads: Array<{ cursor: string; limit: number }> = [];
  const read = async (cursor: string, limit: number) => {
    reads.push({ cursor, limit });
    const start = Number(cursor);
    if (start > length) return { cursor, next_cursor: String(length), reset: true, messages: [] };
    const end = Math.min(start + limit, length);
    const messages = Array.from({ length: end - start }, (_, k) => {
      const i = start + k;
      return {
        id: `m${i}`,
        role: i % 2 ? "assistant" : "user",
        content: `#${i}`,
        created_at: "t",
        ...(hidden(i) ? { injected: true } : {}),
      };
    });
    return { cursor, next_cursor: String(end), reset: false, messages };
  };
  return { read, reads };
}

const ids = (page: { messages: Record<string, unknown>[] }) => page.messages.map((m) => m.id);
const PROBE = { cursor: HISTORY_PAST_END, limit: 1 };

describe("history paging", () => {
  const history = async (length: number, positions: { before?: string; since?: string }, hidden?: (i: number) => boolean) => {
    const log = followLog(length, hidden);
    return { page: await readHistory(positions, log.read), reads: log.reads };
  };

  it("reads the newest page and offers older ones only when it does not start the log", async () => {
    const exact = await history(200, {});
    expect(exact.reads).toEqual([PROBE, { cursor: "0", limit: 200 }]);
    expect(exact.page.before).toBeUndefined();
    expect(exact.page.messages).toHaveLength(200);

    const oneMore = await history(201, {});
    expect(oneMore.reads.at(-1)).toEqual({ cursor: "1", limit: 200 });
    expect(oneMore.page.before).toBe("1");
    expect(ids(oneMore.page)[0]).toBe("m1");

    // A short log reads from its start.
    const short = await history(30, {});
    expect(short.reads.at(-1)).toEqual({ cursor: "0", limit: 200 });
    expect(await history(0, {})).toMatchObject({ page: { messages: [] } });
  });

  it("reads the page right before a position, never overlapping what is shown", async () => {
    const deep = await history(450, { before: "250" });
    expect(deep.reads).toEqual([{ cursor: "50", limit: 200 }]);
    expect(deep.page.before).toBe("50");
    expect(ids(deep.page)).toEqual(Array.from({ length: 200 }, (_, k) => `m${50 + k}`));

    const near = await history(450, { before: "150" });
    expect(near.reads).toEqual([{ cursor: "0", limit: 150 }]);
    expect(near.page.before).toBeUndefined();

    const none = await history(450, { before: "0" });
    expect(none.reads).toEqual([]);
    expect(none.page).toEqual({ messages: [] });
  });

  it("keeps reading back past pages that show nothing, within a bound", async () => {
    const skipped = await history(800, { before: "600" }, (i) => i >= 400 && i < 600);
    expect(skipped.reads).toEqual([
      { cursor: "400", limit: 200 },
      { cursor: "200", limit: 200 },
    ]);
    expect(skipped.page.before).toBe("200");

    const bounded = await history(2000, { before: "2000" }, () => true);
    expect(bounded.reads).toHaveLength(5);
    expect(bounded.page).toEqual({ messages: [], before: "1000" });
  });

  it("reports a reset log instead of an empty older page", async () => {
    expect((await history(100, { before: "350" })).page).toEqual({ messages: [], reset: true });
  });

  it("reads from a kept start to the newest message, and says when the log was reset", async () => {
    const kept = await history(650, { since: "100" });
    expect(kept.reads).toEqual([PROBE, { cursor: "100", limit: 200 }, { cursor: "300", limit: 200 }, { cursor: "500", limit: 200 }]);
    expect(kept.page.messages).toHaveLength(550);
    expect(kept.page.before).toBe("100");

    const reset = await history(250, { since: "400" });
    expect(reset.reads).toEqual([PROBE, { cursor: "50", limit: 200 }]);
    expect(reset.page).toMatchObject({ before: "50", reset: true });
  });

  it("does not trust a log length it cannot read", async () => {
    const read = async (cursor: string) =>
      cursor === HISTORY_PAST_END
        ? { messages: [], next_cursor: "lots" }
        : { messages: cursor === "0" ? [{ id: "m0", role: "user", content: "Hi" }] : [], next_cursor: "1" };
    expect(await readHistory({}, read)).toEqual({ messages: [{ id: "m0", role: "user", content: "Hi", createdAt: undefined }] });
    const kept = await readHistory({ since: "40" }, read).catch((e: unknown) => e);
    expect(clientReasonOf(kept)).toBe("unexpected-answer");
    // A failed read worth retrying, never a reset that drops the pages shown.
    expect(classifyError(kept)).toMatchObject({ retryable: true, code: "UNAVAILABLE" });
  });

  it("stops a kept-start read whose answer does not move forward", async () => {
    const reads: string[] = [];
    const read = async (cursor: string) => {
      reads.push(cursor);
      return cursor === HISTORY_PAST_END
        ? { messages: [], next_cursor: "900" }
        : { messages: [{ id: `m${cursor}`, role: "user", content: "x" }], next_cursor: cursor };
    };
    const page = await readHistory({ since: "10" }, read);
    expect(reads).toEqual([HISTORY_PAST_END, "10"]);
    expect(ids(page)).toEqual(["m10"]);
  });

  it("refuses a position it never handed out, before any read", async () => {
    const log = followLog(500);
    for (const bad of ["abc", "-1", "1e3", "1.5", "", "1234567890"]) {
      for (const key of ["before", "since"]) {
        expect(clientReasonOf(await readHistory({ [key]: bad }, log.read).catch((e: unknown) => e))).toBe("incomplete-request");
      }
    }
    expect(log.reads).toEqual([]);
  });

  it("drops server-written and empty turns, and names a row without an id by its position", () => {
    const raw = {
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "x", injected: true },
        { role: "tool", content: "y" },
        { role: "assistant", content: "" },
        { id: "m4", role: "assistant", content: "Hello", created_at: "t" },
      ],
    };
    expect(mapHistory(raw, 100).messages).toEqual([
      { id: "p100", role: "user", content: "Hi", createdAt: undefined },
      { id: "m4", role: "assistant", content: "Hello", createdAt: "t" },
    ]);
    expect(mapHistory(raw).messages[0]?.id).toBeUndefined();
  });

  it("keeps the files a turn holds by kind and name, and an agent turn's by its path without the token", () => {
    const shot = { id: "u1", kind: "image", mime_type: "image/png", path: "/v1/files/ws/shot.png?ft=secret" };
    const raw = {
      messages: [
        { role: "assistant", content: "Screenshot's in", media_refs: [shot] },
        { role: "tool", content: "raw tool output", media_refs: [shot, { kind: "binary", path: "/x" }] },
        { role: "assistant", content: "", media_refs: [{ mime_type: "application/pdf", path: "/a/report.pdf" }] },
      ],
    };
    const out = mapHistory(raw, 0).messages;
    const image = { kind: "image", name: "shot.png", mimeType: "image/png" };
    expect(out).toEqual([
      {
        id: "p0",
        role: "assistant",
        content: "Screenshot's in",
        midTurn: true,
        createdAt: undefined,
        attachments: [{ ...image, path: "/v1/files/ws/shot.png" }],
      },
      // A tool's file is shown, never opened: only an agent's own turn delivered it.
      { id: "p1", role: "assistant", content: "", midTurn: true, createdAt: undefined, attachments: [image] },
      {
        id: "p2",
        role: "assistant",
        content: "",
        createdAt: undefined,
        attachments: [{ kind: "document", name: "report.pdf", mimeType: "application/pdf" }],
      },
    ]);
    expect(JSON.stringify(out)).not.toContain("ft=");
  });
});

describe("files a person's history turn carried", () => {
  const user = (extra: Record<string, unknown>) => ({ role: "user", content: "Read these", ...extra });

  it("shows a user turn's history attachments by name, kind and size, with no path to open them by", () => {
    const raw = {
      messages: [
        user({
          attachments: [
            { filename: "Q3 final report.pdf", mime_type: "application/pdf", kind: "document", size: 48213 },
            { filename: "shot.png", mime_type: "image/png", kind: "image" },
          ],
        }),
      ],
    };
    expect(mapHistory(raw, 0).messages).toEqual([
      {
        id: "p0",
        role: "user",
        content: "Read these",
        createdAt: undefined,
        attachments: [
          { kind: "document", name: "Q3 final report.pdf", mimeType: "application/pdf", size: 48213 },
          { kind: "image", name: "shot.png", mimeType: "image/png" },
        ],
      },
    ]);
  });

  it("marks an agent's words before a tool as mid-turn, never its last ones", () => {
    const messages = [
      { role: "user", content: "Look it up" },
      { role: "assistant", content: "Let me look" },
      { role: "tool", content: "found" },
      { role: "assistant", content: "Here it is" },
    ];
    const marks = mapHistory({ messages }).messages.map((m) => [m.content, m.midTurn]);
    expect(marks).toEqual([
      ["Look it up", undefined],
      ["Let me look", true],
      ["Here it is", undefined],
    ]);
  });

  it("marks an agent's words as mid-turn by the tools it called, also when no tool's row follows", () => {
    const call = { id: "t1", name: "search" };
    const marks = (extra: object) =>
      mapHistory({ messages: [{ role: "assistant", content: "Let me look", ...extra }] }).messages[0]?.midTurn;
    expect(marks({ tool_calls: [call] })).toBe(true);
    for (const tool_calls of [[], null, "search"]) expect(marks({ tool_calls })).toBeUndefined();
    expect(mapHistory({ messages: [{ role: "user", content: "hi", tool_calls: [call] }] }).messages[0]?.midTurn).toBeUndefined();
  });

  it("keeps a turn that only carried files, and names a file without a name by nothing (its kind shows)", () => {
    const out = mapHistory({ messages: [user({ content: "", attachments: [{ mime_type: "audio/ogg", kind: "audio", size: 0 }] })] }, 0);
    expect(out.messages[0]).toMatchObject({ role: "user", content: "", attachments: [{ kind: "audio", name: "", size: 0 }] });
    const blank = mapHistory({ messages: [user({ attachments: [{ filename: "\u202e\u200f ", kind: "document" }] })] }, 0);
    expect(blank.messages[0]?.attachments).toEqual([{ kind: "document", name: "" }]);
  });

  it("ignores unknown and extra fields: no path, link or id survives, and a bad size is dropped", () => {
    const raw = {
      messages: [
        user({
          attachments: [
            {
              filename: "notes.txt",
              mime_type: "text/plain",
              kind: "spreadsheet",
              size: -4,
              path: "/v1/files/app/ws/notes.txt?ft=tok.1",
              url: "https://example.test/x",
              id: "f_1",
            },
            { kind: "image", path: "/v1/files/app/ws/secret-name.png", size: 1.5 },
            { filename: "untyped.bin" },
            { filename: "clip.mp4", mime_type: "video/mp4" },
            "not a file",
            null,
          ],
        }),
      ],
    };
    const out = mapHistory(raw, 0).messages;
    expect(out[0]?.attachments).toEqual([
      { kind: "document", name: "notes.txt", mimeType: "text/plain" },
      { kind: "image", name: "" },
      { kind: "document", name: "untyped.bin" },
      { kind: "video", name: "clip.mp4", mimeType: "video/mp4" },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/path|url|f_1|secret-name|ft=/);
  });

  it("strips bidi controls from a name so it cannot read as another extension, and caps a long name", () => {
    const spoof = "invoice\u202Efdp.exe";
    const long = `${"a".repeat(300)}.pdf`;
    const out = mapHistory(
      {
        messages: [
          user({
            attachments: [
              { filename: spoof, kind: "document" },
              { filename: long, kind: "document" },
            ],
          }),
        ],
      },
      0,
    );
    const names = ((out.messages[0]?.attachments ?? []) as { name: string }[]).map((a) => a.name);
    expect(names[0]).toBe("invoicefdp.exe");
    expect(names[1]?.length).toBeLessThanOrEqual(255);
    expect(names[1]?.endsWith(".pdf")).toBe(true);
  });

  it("lists a user turn's files once: its attachments replace any media_refs it also has", () => {
    const refs = [{ kind: "document", mime_type: "text/plain", path: "/v1/files/app/ws/notes.txt" }];
    const raw = {
      messages: [user({ attachments: [{ filename: "notes.txt", mime_type: "text/plain", kind: "document", size: 9 }], media_refs: refs })],
    };
    expect(mapHistory(raw, 0).messages[0]?.attachments).toEqual([{ kind: "document", name: "notes.txt", mimeType: "text/plain", size: 9 }]);
    // Without attachments, its media_refs still show, as before.
    const refsOnly = mapHistory({ messages: [user({ media_refs: refs })] }, 0);
    expect(refsOnly.messages[0]?.attachments).toEqual([{ kind: "document", name: "notes.txt", mimeType: "text/plain" }]);
  });

  it("reads attachments on user turns only: an agent's turn keeps its media_refs, and a turn with neither lists none", () => {
    const shot = { kind: "image", mime_type: "image/png", path: "/v1/files/ws/shot.png?ft=tok.1" };
    const forged = [{ filename: "x.pdf", kind: "document", path: "/v1/files/ws/x.pdf" }];
    const raw = {
      messages: [
        { role: "assistant", content: "Here", media_refs: [shot], attachments: forged },
        { role: "assistant", content: "Only words", attachments: forged },
        { role: "tool", content: "", attachments: forged },
        user({}),
      ],
    };
    const out = mapHistory(raw, 0).messages;
    expect(out).toEqual([
      {
        id: "p0",
        role: "assistant",
        content: "Here",
        createdAt: undefined,
        attachments: [{ kind: "image", name: "shot.png", mimeType: "image/png", path: "/v1/files/ws/shot.png" }],
      },
      { id: "p1", role: "assistant", content: "Only words", midTurn: true, createdAt: undefined },
      { id: "p3", role: "user", content: "Read these", createdAt: undefined },
    ]);
  });
});

describe("conversation list paging", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, k) => ({ key: `s${k}`, agent_key: "lan-bot" }));

  it("offers the next page while the total says more remain, counting rows it drops", () => {
    expect(mapSessionsPage({ sessions: rows(50), total: 120 }, 0, 1000)).toMatchObject({ nextCursor: "50" });
    expect(mapSessionsPage({ sessions: rows(20), total: 120 }, 100, 1000)).not.toHaveProperty("nextCursor");
    const dropped = mapSessionsPage({ sessions: [...rows(49), { title: "no key" }], total: 51 }, 0, 1000);
    expect(dropped.sessions).toHaveLength(49);
    expect(dropped.nextCursor).toBe("50");
  });

  it("offers no next page without a usable total, after an empty page, at the total, or past the largest offset", () => {
    for (const answer of [
      { sessions: rows(50) },
      { sessions: rows(50), total: "many" },
      { sessions: rows(50), total: -1 },
      { sessions: [], total: 120 },
      { sessions: rows(50), total: 50 },
    ]) {
      expect(mapSessionsPage(answer, 0, 1000)).not.toHaveProperty("nextCursor");
    }
    expect(mapSessionsPage({ sessions: rows(50), total: 5000 }, 950, 1000)).toHaveProperty("nextCursor", "1000");
    expect(mapSessionsPage({ sessions: rows(50), total: 5000 }, 1000, 1000)).not.toHaveProperty("nextCursor");
  });

  it("takes a list position only within its bound", () => {
    expect(relayPosition(undefined, 100)).toBeUndefined();
    expect(relayPosition("100", 100)).toBe(100);
    const refused = (() => {
      try {
        relayPosition("101", 100);
      } catch (error) {
        return error;
      }
    })();
    expect(clientReasonOf(refused)).toBe("incomplete-request");
  });
});

describe("agents and conversations", () => {
  it("maps each agent by its key, and drops rows without one", () => {
    const raw = {
      agents: [{ key: "lan-bot", name: "Lan", status: "ready", is_super: true }, { key: "helper" }, { name: "no key" }, "x"],
    };
    expect(mapAgents(raw)).toEqual({
      agents: [
        { id: "lan-bot", key: "lan-bot", name: "Lan", status: "ready", isSuper: true },
        { id: "helper", key: "helper", name: undefined, status: undefined, isSuper: false },
      ],
    });
    expect(mapAgents({ agents: [{ key: "x", is_super: "true" }] }).agents[0]?.isSuper).toBe(false);
    expect(mapAgents(null)).toEqual({ agents: [] });
  });

  it("maps each conversation by its key, with its agent, title, time and count", () => {
    const raw = {
      sessions: [
        { key: "s1", agent_key: "lan-bot", title: "Plans", updated_at: "2026-01-02T03:04:05Z", message_count: 4 },
        { title: "no key" },
      ],
    };
    expect(mapSessions(raw)).toEqual({
      sessions: [{ key: "s1", agentId: "lan-bot", title: "Plans", updatedAt: "2026-01-02T03:04:05Z", messageCount: 4 }],
    });
    expect(mapSessions({ sessions: "x" })).toEqual({ sessions: [] });
  });

  it("drops a conversation whose key no host would send, and pages past it", () => {
    const ok = "agent:lan-bot:app:direct:u_1-1";
    const bad = ["a/b", "..", "a%zz", "a%", "k".repeat(SESSION_KEY_MAX + 1), "a\u0085b", "", 7];
    const raw = { sessions: [{ key: ok }, ...bad.map((key) => ({ key }))], total: 20 };
    expect(mapSessions(raw).sessions.map((s) => s.key)).toEqual([ok]);
    // The page still counts the dropped rows, so the next page starts after them.
    expect(mapSessionsPage(raw, 0, 1000)).toMatchObject({ sessions: [{ key: ok }], nextCursor: String(bad.length + 1) });
  });
});

describe("a session key in a path", () => {
  it("encodes a key as one segment, colons and all", () => {
    expect(sessionKeySegment("agent:super-agent:app:direct:u_1-1")).toBe("agent%3Asuper-agent%3Aapp%3Adirect%3Au_1-1");
    expect(sessionKeySegment("a b%2F?#")).toBe("a%20b%252F%3F%23");
    expect(sessionKeySegment("k".repeat(SESSION_KEY_MAX))).toBe("k".repeat(SESSION_KEY_MAX));
  });

  it("refuses a key that could name another path", () => {
    for (const key of [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      "\\",
      "/",
      "a\nb",
      "a\u0000b",
      "a\u007fb",
      "k".repeat(SESSION_KEY_MAX + 1),
      7,
      null,
      undefined,
    ])
      expect(sessionKeySegment(key), JSON.stringify(key)).toBeNull();
    // Dots inside a key are part of its name, not a segment.
    expect(sessionKeySegment("a..b")).toBe("a..b");
  });

  it("applies the rule the desktop host applies: code points, valid escapes, the same encoded set", () => {
    // 512 characters is the cap however many UTF-16 units they take.
    expect(sessionKeySegment("😀".repeat(SESSION_KEY_MAX))).not.toBeNull();
    expect(sessionKeySegment("😀".repeat(SESSION_KEY_MAX + 1))).toBeNull();
    // A `%` is taken only as the start of an escape, and is then encoded itself.
    expect(sessionKeySegment("a%41")).toBe("a%2541");
    for (const key of ["a%", "a%2", "a%zz", "%"]) expect(sessionKeySegment(key), key).toBeNull();
    // Every byte outside the unreserved set is encoded, including the ones encodeURIComponent leaves.
    expect(sessionKeySegment("!'()*")).toBe("%21%27%28%29%2A");
    expect(sessionKeySegment("a-b.c_d~e")).toBe("a-b.c_d~e");
    // A C1 control character and a lone surrogate are not keys.
    for (const key of ["a\u0085b", "a\ud800b", "a\udc00"]) expect(sessionKeySegment(key), JSON.stringify(key)).toBeNull();
    expect(isSessionKey("agent:a1:app:direct:u_1-1")).toBe(true);
    expect(isSessionKey("a%")).toBe(false);
  });
});

describe("usage reads", () => {
  it("asks for the current UTC calendar month by agent, in whole seconds", () => {
    expect(currentMonthUsageQuery(new Date("2026-12-12T15:04:05.678Z"))).toEqual({
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-12T15:04:05Z",
      group_by: "agent",
    });
    // The month is the UTC one, whatever the viewer's zone, and the range is never empty.
    expect(currentMonthUsageQuery(new Date("2027-01-01T00:00:00.400Z"))).toEqual({
      from: "2027-01-01T00:00:00Z",
      to: "2027-01-01T00:00:01Z",
      group_by: "agent",
    });
  });

  const usage = {
    from: "2026-12-01T00:00:00Z",
    to: "2026-12-12T15:04:05Z",
    currency: "USD",
    cost_provenance: { status: "estimated", currency: "USD" },
    breakdown_group_by: "agent",
    total_cost: 12.5,
    total_requests: 40,
    total_errors: 3,
    breakdown: [
      { key: "0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", total_cost: 10 },
      { key: "", total_cost: 2.5 },
      { key: "bad", total_cost: -1 },
      { total_cost: 1 },
      "row",
    ],
  };

  it("asks for the previous UTC calendar month up to the start of this one", () => {
    expect(lastMonthUsageRange(new Date("2026-12-12T15:04:05.678Z"))).toEqual({
      from: "2026-11-01T00:00:00Z",
      to: "2026-12-01T00:00:00Z",
    });
    // January's previous month is December of the year before, in UTC whatever the viewer's zone.
    expect(lastMonthUsageRange(new Date("2027-01-01T00:00:00.400Z"))).toEqual({
      from: "2026-12-01T00:00:00Z",
      to: "2027-01-01T00:00:00Z",
    });
  });

  it("covers chosen UTC days end to end, the last day included, and refuses a range that names no days", () => {
    expect(usageDaysRange("2026-11-03", "2026-11-17")).toEqual({ from: "2026-11-03T00:00:00Z", to: "2026-11-18T00:00:00Z" });
    expect(usageDaysRange("2026-12-31", "2026-12-31")).toEqual({ from: "2026-12-31T00:00:00Z", to: "2027-01-01T00:00:00Z" });
    expect(usageDaysRange("2028-02-28", "2028-02-29")).toEqual({ from: "2028-02-28T00:00:00Z", to: "2028-03-01T00:00:00Z" });
    expect(usageDaysRange("2026-11-17", "2026-11-03")).toBeUndefined();
    expect(usageDaysRange("2026-02-30", "2026-03-02")).toBeUndefined();
    expect(usageDaysRange("", "2026-03-02")).toBeUndefined();
    expect(usageDaysRange("2026-3-1", "2026-03-02")).toBeUndefined();
  });

  it("says why chosen days give no range, and never sends a range the Gateway would refuse as too long", () => {
    // 366 days, both included: `to` is exactly 366 days after `from`, which the Gateway reads.
    expect(usageDaysRange("2024-01-01", "2024-12-31")).toEqual({ from: "2024-01-01T00:00:00Z", to: "2025-01-01T00:00:00Z" });
    expect(usageDaysRefusal("2024-01-01", "2024-12-31")).toBeUndefined();
    // 367 days: `to` would be 2025-01-02, more than 366 days after `from`.
    expect(usageDaysRange("2024-01-01", "2025-01-01")).toBeUndefined();
    expect(usageDaysRefusal("2024-01-01", "2025-01-01")).toBe("too-long");
    expect(usageDaysRefusal("2026-11-17", "2026-11-03")).toBe("reversed");
    // A cleared field, an impossible day, and a year still being typed (Date.UTC reads 0020 as 1920).
    for (const first of ["", "2026-02-30", "0020-10-05", "2026-3-1"])
      expect(usageDaysRefusal(first, "2026-12-01"), first).toBe("incomplete");
    // A year below 1000 is one still being typed, not a range to read.
    for (const day of ["0202-10-05", "0999-12-31"]) {
      expect(usageDaysRefusal(day, "2026-12-01"), day).toBe("incomplete");
      expect(usageDaysRefusal("2026-12-01", day), day).toBe("incomplete");
    }
    expect(usageDaysRange("1000-01-01", "1000-01-02")).toEqual({ from: "1000-01-01T00:00:00Z", to: "1000-01-03T00:00:00Z" });
    expect(USAGE_MAX_DAYS).toBe(366);
  });

  it("reads the screen's period params: a range as sent, nothing as this month, anything else refused", () => {
    const now = new Date("2026-12-12T15:04:05.678Z");
    expect(usageSummaryQuery({ from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }, now)).toEqual({
      from: "2026-11-01T00:00:00Z",
      to: "2026-12-01T00:00:00Z",
      group_by: "agent",
    });
    expect(usageSummaryQuery(undefined, now)).toEqual(currentMonthUsageQuery(now));
    // The demo's own param is never sent on.
    expect(usageSummaryQuery({ period: "last-month" }, now)).toEqual(currentMonthUsageQuery(now));
    for (const bad of [
      { from: "2026-11-01T00:00:00Z" },
      { to: "2026-12-01T00:00:00Z" },
      { from: "2026-11-01", to: 5 },
      { from: "last month", to: "2026-12-01" },
      { from: "2026-11-01&group_by=model", to: "2026-12-01" },
    ]) {
      let err: unknown;
      try {
        usageSummaryQuery(bad, now);
      } catch (e) {
        err = e;
      }
      expect(classifyError(err), JSON.stringify(bad)).toMatchObject({ kind: "invalid" });
    }
  });

  it("carries the total cost, currency, period start and each agent's cost, nothing derived", () => {
    expect(mapUsageSummary(usage)).toEqual({
      spent: 12.5,
      currency: "USD",
      periodStart: "2026-12-01T00:00:00Z",
      breakdown: [
        { id: "0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", kind: "agent", amount: 10 },
        { id: UNATTRIBUTED_USAGE, kind: "other", amount: 2.5 },
      ],
    });
  });

  it("labels an agent's row from the agent list by its id, and only a listed agent's", () => {
    const names = agentNamesById({
      agents: [
        { key: "lan-bot", id: "0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", name: "Lan Bot" },
        { key: "no-id", name: "No id" },
        { key: "blank", id: "x1", name: "  " },
        "agent",
      ],
    });
    expect([...names]).toEqual([["0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", "Lan Bot"]]);
    expect(mapUsageSummary(usage, names).breakdown).toEqual([
      { id: "0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", kind: "agent", amount: 10, label: "Lan Bot" },
      { id: UNATTRIBUTED_USAGE, kind: "other", amount: 2.5 },
    ]);
    expect(agentNamesById(null).size).toBe(0);
  });

  it("carries how fresh the numbers are, and nothing when the server does not know", () => {
    expect(mapUsageSummary({ ...usage, data_through: "2026-12-12T14:00:00Z" }).dataThrough).toBe("2026-12-12T14:00:00Z");
    // `null` is the server not knowing: nothing is carried, so no freshness line is shown.
    expect(mapUsageSummary({ ...usage, data_through: null })).not.toHaveProperty("dataThrough");
    expect(mapUsageSummary(usage)).not.toHaveProperty("dataThrough");
    expect(mapUsageSummary({ ...usage, data_through: 5 })).not.toHaveProperty("dataThrough");
  });

  describe("readUsageSummary", () => {
    const agents = { agents: [{ key: "lan-bot", id: "0b6f6a4e-1c1f-4a55-9a43-2f6d1f0c9a11", name: "Lan Bot" }] };
    const labelOf = (out: Record<string, unknown>) => (out.breakdown as { label?: string }[])[0]?.label;

    it("labels rows when the agent list answers in time", async () => {
      expect(
        labelOf(
          await readUsageSummary(
            async () => usage,
            async () => agents,
          ),
        ),
      ).toBe("Lan Bot");
    });

    it("waits for an agent list that answers after usage but inside the grace", async () => {
      const late = () => new Promise<unknown>((resolve) => setTimeout(() => resolve(agents), 20));
      expect(labelOf(await readUsageSummary(async () => usage, late, undefined, 200))).toBe("Lan Bot");
    });

    it("never fails or waits past its grace on the agent list", async () => {
      expect(
        labelOf(
          await readUsageSummary(
            async () => usage,
            () => Promise.reject(new Error("no")),
          ),
        ),
      ).toBeUndefined();
      let stopped: AbortSignal | undefined;
      const hanging = (signal: AbortSignal) => {
        stopped = signal;
        return new Promise<unknown>(() => {});
      };
      const out = await readUsageSummary(async () => usage, hanging, undefined, 5);
      expect(out.spent).toBe(12.5);
      expect(labelOf(out)).toBeUndefined();
      expect(stopped?.aborted).toBe(true);
    });

    it("fails with the usage read, and stops the agent read with it or with the caller", async () => {
      let stopped: AbortSignal | undefined;
      const watch = (signal: AbortSignal) => {
        stopped = signal;
        return new Promise<unknown>(() => {});
      };
      await expect(readUsageSummary(() => Promise.reject(new Error("usage")), watch)).rejects.toThrow("usage");
      expect(stopped?.aborted).toBe(true);
      const caller = new AbortController();
      const pending = readUsageSummary(() => new Promise(() => {}), watch, caller.signal);
      caller.abort();
      expect(stopped?.aborted).toBe(true);
      void pending;
    });
  });

  it("reports no breakdown for another grouping or a breakdown that is not a list", () => {
    expect(mapUsageSummary({ ...usage, breakdown_group_by: "provider" })).not.toHaveProperty("breakdown");
    expect(mapUsageSummary({ ...usage, breakdown: null })).not.toHaveProperty("breakdown");
  });

  it("maps an answer without a readable total cost to an empty record", () => {
    for (const raw of [null, [], "x", {}, { ...usage, total_cost: "12" }, { ...usage, total_cost: -1 }])
      expect(mapUsageSummary(raw), JSON.stringify(raw)).toEqual({});
  });

  const policy = (extra: Record<string, unknown>) => ({
    id: "p1",
    agent_id: null,
    provider_id: null,
    provider_type: null,
    model_id: null,
    window: "month",
    max_tokens: null,
    max_cost_micros: 50_000_000,
    source: "manual",
    enabled: true,
    priority: 0,
    ...extra,
  });

  // The limits the screen reads beside the caps list, which has tests of its own below.
  const limitsOf = (raw: unknown) => {
    const { caps: _caps, ...limits } = mapUsageCaps(raw);
    return limits;
  };

  it("reads the tightest enabled workspace-wide monthly cost cap, in USD", () => {
    const caps = {
      policies: [
        policy({ id: "a", max_cost_micros: 80_000_000 }),
        policy({ id: "b", max_cost_micros: 50_000_000 }),
        policy({ id: "off", max_cost_micros: 1_000_000, enabled: false }),
        policy({ id: "agent", max_cost_micros: 1_000_000, agent_id: "0b6f" }),
        policy({ id: "model", max_cost_micros: 1_000_000, model_id: "m1" }),
        policy({ id: "day", max_cost_micros: 1_000_000, window: "day" }),
        policy({ id: "tokens", max_cost_micros: null, max_tokens: 10 }),
      ],
      utilization: [],
    };
    expect(limitsOf(caps)).toEqual({ currency: "USD", monthlyCap: 50 });
  });

  it("reads an enabled $0 cap as a $0 cap, the tightest there is, and never a negative limit", () => {
    expect(limitsOf({ policies: [policy({ max_cost_micros: 0 })] })).toEqual({ currency: "USD", monthlyCap: 0 });
    expect(limitsOf({ policies: [policy({ id: "a", max_cost_micros: 50_000_000 }), policy({ id: "b", max_cost_micros: 0 })] })).toEqual({
      currency: "USD",
      monthlyCap: 0,
    });
    expect(limitsOf({ policies: [policy({ max_cost_micros: 0, enabled: false })] })).toEqual({ currency: "USD", monthlyCap: null });
    expect(limitsOf({ policies: [policy({ max_cost_micros: -1 })] })).toEqual({ currency: "USD", monthlyCap: null });
    expect(limitsOf({ policies: [policy({ run_origin: "cron", max_cost_micros: 0 })] })).toEqual({
      currency: "USD",
      monthlyCap: null,
      originCaps: [{ origin: "cron", monthlyCap: 0 }],
    });
    expect(mapUsageCaps({ policies: [policy({ max_cost_micros: 0 })] }).caps).toEqual([
      { id: "p1", window: "month", enabled: true, scope: [], costLimit: 0 },
    ]);
  });

  it("keeps who keeps a cap, so an agent's budget cap is not offered for change", () => {
    expect(mapUsageCaps({ policies: [policy({ max_cost_micros: 1_000_000, source: "agent_budget_monthly_cents" })] }).caps).toEqual([
      { id: "p1", window: "month", enabled: true, scope: [], costLimit: 1, source: "agent_budget_monthly_cents" },
    ]);
  });

  it("counts a cap whose run origin is null as the workspace cap", () => {
    expect(limitsOf({ policies: [policy({ run_origin: null, max_cost_micros: 30_000_000 })] })).toEqual({
      currency: "USD",
      monthlyCap: 30,
    });
  });

  it("counts a cap without the run origin field (an older server) as the workspace cap", () => {
    const old = policy({ max_cost_micros: 30_000_000 });
    expect(old).not.toHaveProperty("run_origin");
    expect(limitsOf({ policies: [old] })).toEqual({ currency: "USD", monthlyCap: 30 });
  });

  it("never reads a cap scoped to a run origin as the workspace cap, and lists it under its origin verbatim", () => {
    const caps = {
      policies: [
        policy({ id: "all", run_origin: null, max_cost_micros: 80_000_000 }),
        policy({ id: "cron", run_origin: "cron", max_cost_micros: 5_000_000 }),
        policy({ id: "cron-tighter", run_origin: "cron", max_cost_micros: 2_000_000 }),
        policy({ id: "later", run_origin: "Batch-Import", max_cost_micros: 7_000_000 }),
        policy({ id: "agent", run_origin: "proactive", agent_id: "0b6f", max_cost_micros: 1_000_000 }),
        policy({ id: "off", run_origin: "event", enabled: false, max_cost_micros: 1_000_000 }),
      ],
    };
    expect(limitsOf(caps)).toEqual({
      currency: "USD",
      monthlyCap: 80,
      // In the server's order; the screen orders rows by their label.
      originCaps: [
        { origin: "cron", monthlyCap: 2 },
        { origin: "Batch-Import", monthlyCap: 7 },
      ],
    });
    // Only scoped caps: no workspace cap is set.
    expect(limitsOf({ policies: [policy({ run_origin: "proactive" })] })).toEqual({
      currency: "USD",
      monthlyCap: null,
      originCaps: [{ origin: "proactive", monthlyCap: 50 }],
    });
  });

  it("keeps a cap whose run origin it cannot read as a scoped cap without a name, never as the workspace cap", () => {
    for (const run_origin of ["", "  ", 7, true, { name: "cron" }]) {
      expect(limitsOf({ policies: [policy({ run_origin })] }), String(run_origin)).toEqual({
        currency: "USD",
        monthlyCap: null,
        originCaps: [{ origin: null, monthlyCap: 50 }],
      });
    }
  });

  it("says no monthly cap is set as null, and maps an unreadable answer to an empty record", () => {
    expect(limitsOf({ policies: [], utilization: [] })).toEqual({ currency: "USD", monthlyCap: null });
    expect(limitsOf({ policies: [policy({ window: "week" })] })).toEqual({ currency: "USD", monthlyCap: null });
    for (const raw of [null, {}, { policies: "x" }]) expect(limitsOf(raw)).toEqual({});
  });

  it("lists every cap as reported, with its window's use joined by policy id, never summed or derived", () => {
    const caps = {
      policies: [
        policy({ id: "ws", max_cost_micros: 80_000_000 }),
        policy({ id: "agent-day", window: "day", agent_id: "0b6f6a4e", run_origin: "cron", max_cost_micros: 2_500_000 }),
        policy({
          id: "model-tokens",
          window: "hour",
          model_id: " gpt-x ",
          provider_type: "openai",
          max_cost_micros: null,
          max_tokens: 1000,
        }),
        policy({ id: "conn", window: "week", provider_id: "9c0d", enabled: false, run_origin: 7 }),
        policy({ id: "no-limit", max_cost_micros: null, max_tokens: null }),
        policy({ id: "", max_cost_micros: 1 }),
        "policy",
      ],
      utilization: [
        {
          policy_id: "ws",
          window_start: "2026-12-01T00:00:00Z",
          window_end: "2027-01-01T00:00:00Z",
          used_tokens: 10,
          reserved_tokens: 0,
          used_cost_micros: 12_340_000,
          reserved_cost_micros: 500_000,
        },
        { policy_id: "model-tokens", used_tokens: 400, reserved_tokens: 25, used_cost_micros: "x", reserved_cost_micros: -1 },
        { policy_id: "ws", used_cost_micros: 99_000_000 },
      ],
    };
    expect(mapUsageCaps(caps).caps).toEqual([
      {
        id: "ws",
        window: "month",
        enabled: true,
        scope: [],
        costLimit: 80,
        use: { usedCost: 12.34, heldCost: 0.5, usedTokens: 10, heldTokens: 0, windowEnd: "2027-01-01T00:00:00Z" },
      },
      // An agent or provider connection is named by kind, never by its id.
      { id: expect.any(String), window: "day", enabled: true, scope: [{ kind: "agent" }], origin: "cron", costLimit: 2.5 },
      {
        id: "model-tokens",
        window: "hour",
        enabled: true,
        scope: [
          { kind: "provider-type", name: "openai" },
          { kind: "model", name: "gpt-x" },
        ],
        tokenLimit: 1000,
        use: { usedTokens: 400, heldTokens: 25 },
      },
      { id: expect.any(String), window: "week", enabled: false, scope: [{ kind: "provider" }], origin: null, costLimit: 50 },
    ]);
    expect(JSON.stringify(mapUsageCaps(caps).caps)).not.toMatch(/0b6f6a4e|9c0d/);
  });

  it("lists no caps when none are set, and lists them without use when the answer has no windows", () => {
    expect(mapUsageCaps({ policies: [], utilization: [] }).caps).toEqual([]);
    expect(mapUsageCaps({ policies: [policy({})] }).caps).toEqual([{ id: "p1", window: "month", enabled: true, scope: [], costLimit: 50 }]);
  });

  it("leaves out a cap whose provider type or model names nothing readable, never listing it as workspace-wide", () => {
    for (const extra of [{ provider_type: "  " }, { model_id: " \t" }, { provider_type: 7 }, { model_id: { name: "m" } }]) {
      const mapped = mapUsageCaps({ policies: [policy(extra)] });
      // The same policy is a scope for the monthly cap too: neither read calls it the workspace's.
      expect(mapped, JSON.stringify(extra)).toEqual({ currency: "USD", monthlyCap: null, caps: [] });
    }
  });
});

describe("knowledge relay reads", () => {
  const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

  it("builds the document list query with the fixed page size, refusing a filter or cursor outside the relay's shape", () => {
    expect(knowledgeDocumentsQuery(undefined)).toEqual({ limit: KNOWLEDGE_PAGE });
    const query = knowledgeDocumentsQuery({ filter: "team", cursor: "eyJwIjoyfQ", limit: 100 });
    // The page size is never the caller's: a cursor belongs to one size.
    expect(query).toEqual({ filter: "team", limit: 25, cursor: "eyJwIjoyfQ" });
    expect(knowledgeDocumentsSearch(query)).toBe("filter=team&limit=25&cursor=eyJwIjoyfQ");
    expect(knowledgeDocumentsSearch({ limit: 25 })).toBe("limit=25");
    for (const bad of [
      { filter: "private" },
      { filter: "" },
      { filter: 1 },
      { cursor: "" },
      { cursor: "a=b" },
      { cursor: "a".repeat(129) },
    ])
      expect(() => knowledgeDocumentsQuery(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("takes only a UUID as a document id", () => {
    expect(knowledgeDocumentIdOf({ documentId: DOC })).toBe(DOC);
    expect(knowledgeDocumentIdOf({ documentId: DOC.toUpperCase() })).toBe(DOC.toUpperCase());
    for (const bad of [
      undefined,
      {},
      { documentId: "" },
      { documentId: `${DOC}/x` },
      { documentId: "../x" },
      { documentId: DOC.replace("-", "%2D") },
    ])
      expect(() => knowledgeDocumentIdOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("maps a document page, carrying only string fields and the next cursor when there is one", () => {
    const row = {
      id: DOC,
      title: "Return policy",
      path: "policies/returns.md",
      doc_type: "markdown",
      scope: "shared",
      summary: "",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-10T08:00:00Z",
      owner: "u_1",
    };
    expect(
      mapKnowledgeDocumentsPage({ documents: [row, { title: "no id" }, null, { id: "", title: "empty id" }], next_cursor: "eyJwIjoyfQ" }),
    ).toEqual({
      documents: [
        {
          id: DOC,
          title: "Return policy",
          path: "policies/returns.md",
          docType: "markdown",
          scope: "shared",
          summary: "",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-10T08:00:00Z",
        },
      ],
      nextCursor: "eyJwIjoyfQ",
    });
    // A null or absent field stays absent; no cursor is the last page.
    expect(mapKnowledgeDocumentsPage({ documents: [{ id: DOC, title: null, summary: 3 }], next_cursor: null })).toEqual({
      documents: [{ id: DOC }],
    });
    expect(mapKnowledgeDocumentsPage({ documents: [] })).toEqual({ documents: [] });
    for (const raw of [null, {}, { documents: "x" }]) expect(mapKnowledgeDocumentsPage(raw)).toEqual({});
  });

  it("maps a document detail, carrying an empty text as empty and a missing one as missing", () => {
    expect(mapKnowledgeDocumentDetail({ document: { id: DOC, content: "" } })).toEqual({ document: { id: DOC, content: "" } });
    expect(mapKnowledgeDocumentDetail({ document: { id: DOC, content: null } })).toEqual({ document: { id: DOC } });
    for (const raw of [null, {}, { document: null }, { document: { title: "no id" } }]) expect(mapKnowledgeDocumentDetail(raw)).toEqual({});
  });

  it("takes search params as the relay's body: the query trimmed, limit only when given, anything else refused", () => {
    expect(knowledgeSearchOf({ query: "  return policy\u3000" })).toEqual({ query: "return policy" });
    expect(knowledgeSearchOf({ query: "a", limit: 50 })).toEqual({ query: "a", limit: 50 });
    expect(knowledgeSearchOf({ query: "\u0085" })).toEqual({ query: "\u0085" });
    expect(knowledgeSearchOf({ query: "😀".repeat(500) })).toEqual({ query: "😀".repeat(500) });
    for (const bad of [
      undefined,
      null,
      "a",
      {},
      { query: null },
      { query: "" },
      { query: " \ufeff\u2028 " },
      { query: "😀".repeat(501) },
      { query: "a\ud800" },
      { query: "a", limit: null },
      { query: "a", limit: 0 },
      { query: "a", limit: 51 },
      { query: "a", limit: 1.5 },
      { query: "a", filter: "team" },
      // Fits once trimmed, but the body as sent is over the relay's 8 KiB.
      { query: `${" ".repeat(8192)}a` },
    ])
      expect(() => knowledgeSearchOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("maps search hits in the relay's order, keeping a malformed hit in its place and a missing score missing", () => {
    const doc = { id: DOC, title: "Return policy", scope: "shared", doc_type: "markdown", updated_at: "2026-12-10T08:00:00Z" };
    expect(
      mapKnowledgeSearch({
        results: [
          { document: doc, score: 0.9 },
          { document: { title: "no id" }, score: 0.5 },
          null,
          { document: { id: DOC }, score: "high" },
          { document: { id: DOC }, score: Number.NaN },
        ],
      }),
    ).toEqual({
      results: [
        {
          document: { id: DOC, title: "Return policy", scope: "shared", docType: "markdown", updatedAt: "2026-12-10T08:00:00Z" },
          score: 0.9,
        },
        null,
        null,
        { document: { id: DOC } },
        { document: { id: DOC } },
      ],
    });
    expect(mapKnowledgeSearch({ results: [] })).toEqual({ results: [] });
    for (const raw of [null, {}, { results: "x" }, { documents: [] }]) expect(mapKnowledgeSearch(raw)).toEqual({});
  });
});

describe("activity relay reads", () => {
  const TRACE = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

  it("builds the activity query with the fixed page size, refusing an outcome or cursor outside the relay's shape", () => {
    expect(activityQuery(undefined)).toEqual({ limit: ACTIVITY_PAGE });
    const query = activityQuery({ outcome: "unknown", cursor: "eyJiIjoiMjAyNiJ9", limit: 100 });
    // The page size is never the caller's.
    expect(query).toEqual({ outcome: "unknown", limit: 50, cursor: "eyJiIjoiMjAyNiJ9" });
    expect(activitySearch(query)).toBe("outcome=unknown&limit=50&cursor=eyJiIjoiMjAyNiJ9");
    expect(activitySearch({ limit: 50 })).toBe("limit=50");
    // The relay's cursor may be longer than a knowledge cursor: up to 200 characters.
    expect(activityQuery({ cursor: "a".repeat(200) }).cursor).toHaveLength(200);
    for (const bad of [
      { outcome: "allowed" },
      { outcome: "" },
      { outcome: "Denied" },
      { cursor: "" },
      { cursor: "a=b" },
      { cursor: 3 },
      { cursor: "a".repeat(201) },
    ])
      expect(() => activityQuery(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("maps an activity page, carrying only fields the relay sent and leaving a malformed row as null", () => {
    const row = {
      at: "2026-12-12T09:16:02Z",
      actor_chain: [{ kind: "user", id: "u_1", name: "Lan" }],
      action: "email.send",
      target: { type: "chat", id: "agent:quote:main" },
      outcome: "succeeded",
      trace_ref: TRACE,
      summary: "never carried",
    };
    expect(
      mapActivityPage({
        rows: [
          row,
          { at: "x", action: "a", outcome: "unknown" },
          null,
          { ...row, target: { id: "no type" } },
          { ...row, action: "", target: { type: "" } },
        ],
        next_cursor: "eyJwIjoyfQ",
        unavailable_sources: ["audit", 3],
      }),
    ).toEqual({
      rows: [
        {
          at: "2026-12-12T09:16:02Z",
          actors: [{ kind: "user", id: "u_1", name: "Lan" }],
          action: "email.send",
          target: { type: "chat", id: "agent:quote:main" },
          outcome: "succeeded",
          traceRef: TRACE,
        },
        null,
        null,
        null,
        // An empty action or target type is the server's answer, carried as sent.
        {
          at: "2026-12-12T09:16:02Z",
          actors: [{ kind: "user", id: "u_1", name: "Lan" }],
          action: "",
          target: { type: "" },
          outcome: "succeeded",
          traceRef: TRACE,
        },
      ],
      nextCursor: "eyJwIjoyfQ",
      unavailableSources: ["audit"],
    });
    // A system row: no actor id or name, no target id, no trace. Null stays absent.
    expect(
      mapActivityPage({
        rows: [
          {
            at: "t",
            actor_chain: [{ kind: "system", id: null }],
            action: "a",
            target: { type: "workspace", id: null },
            outcome: "unknown",
            trace_ref: null,
          },
        ],
        next_cursor: null,
      }),
    ).toEqual({ rows: [{ at: "t", actors: [{ kind: "system" }], action: "a", target: { type: "workspace" }, outcome: "unknown" }] });
    // An empty page is a real answer; a missing list is unreadable.
    expect(mapActivityPage({ rows: [] })).toEqual({ rows: [] });
    for (const raw of [null, {}, { rows: "x" }]) expect(mapActivityPage(raw)).toEqual({});
  });
});

describe("connectors relay reads", () => {
  const MCP = "mcp_6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
  const CHANNEL = "channel_0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

  it("takes only skill or package as an installed kind", () => {
    expect(installedKindOf({ kind: "skill" })).toBe("skill");
    expect(installedKindOf({ kind: "package" })).toBe("package");
    for (const bad of [undefined, {}, { kind: "" }, { kind: "Skill" }, { kind: "plugin" }, { kind: ["skill"] }])
      expect(() => installedKindOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("checks a connector id as an MCP server or channel UUID", () => {
    expect(CONNECTOR_ID.test(MCP)).toBe(true);
    expect(CONNECTOR_ID.test(CHANNEL.toUpperCase().replace("CHANNEL", "channel"))).toBe(true);
    for (const bad of ["", "mcp_", "mcp_x", `skill_${MCP.slice(4)}`, `${MCP}/reconnect`, `../${MCP}`])
      expect(CONNECTOR_ID.test(bad), bad).toBe(false);
  });

  it("maps the connector list, keeping the server's status word and only a true needs_reconnect", () => {
    const mcp = {
      id: MCP,
      kind: "mcp",
      name: "Sheets",
      transport: "streamable-http",
      enabled: true,
      status: "reauthorization_required",
      last_error_code: "invalid_grant",
      needs_reconnect: true,
      url: "https://never.carried",
    };
    const channel = {
      id: CHANNEL,
      kind: "channel",
      name: "Zalo OA",
      transport: "zalo_oa",
      enabled: false,
      status: "disabled",
      needs_reconnect: false,
    };
    expect(
      mapConnectors({ connectors: [mcp, channel, { id: "mcp_x", kind: "mcp" }, { ...channel, enabled: "yes" }], truncated: true }),
    ).toEqual({
      connectors: [
        {
          id: MCP,
          kind: "mcp",
          name: "Sheets",
          transport: "streamable-http",
          enabled: true,
          status: "reauthorization_required",
          lastErrorCode: "invalid_grant",
          needsReconnect: true,
        },
        { id: CHANNEL, kind: "channel", name: "Zalo OA", transport: "zalo_oa", enabled: false, status: "disabled", needsReconnect: false },
        null,
        null,
      ],
      truncated: true,
    });
    // A null error code stays absent, and a missing needs_reconnect is false.
    expect(mapConnectors({ connectors: [{ ...channel, last_error_code: null, needs_reconnect: undefined }] })).toEqual({
      connectors: [
        { id: CHANNEL, kind: "channel", name: "Zalo OA", transport: "zalo_oa", enabled: false, status: "disabled", needsReconnect: false },
      ],
    });
    expect(mapConnectors({ connectors: [] })).toEqual({ connectors: [] });
    for (const raw of [null, {}, { connectors: "x" }]) expect(mapConnectors(raw)).toEqual({});
  });

  it("maps the installed inventory, keeping which package managers could not be listed", () => {
    const skill = { name: "pdf", version: "3", source: "workspace", status: "missing_dependencies" };
    expect(mapInstalled({ items: [skill, { name: "x", version: 3, source: "pip", status: "installed" }] })).toEqual({
      items: [skill, null],
    });
    expect(mapInstalled({ items: [], unavailable_sources: ["pip", null], truncated: true })).toEqual({
      items: [],
      truncated: true,
      unavailableSources: ["pip"],
    });
    // An empty list of failed managers is carried: every manager was listed.
    expect(mapInstalled({ items: [], unavailable_sources: [] })).toEqual({ items: [], unavailableSources: [] });
    for (const raw of [null, {}, { items: "x" }]) expect(mapInstalled(raw)).toEqual({});
  });
});

describe("trace relay read", () => {
  const TRACE = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

  it("takes a trace id only as a UUID, untrimmed, in any case", () => {
    expect(traceIdOf({ traceId: TRACE })).toBe(TRACE);
    expect(traceIdOf({ traceId: TRACE.toUpperCase() })).toBe(TRACE.toUpperCase());
    for (const bad of [
      undefined,
      {},
      { traceId: "" },
      { traceId: 5 },
      { traceId: ` ${TRACE}` },
      { traceId: `${TRACE} ` },
      { traceId: `${TRACE}\n` },
      { traceId: `\u3000${TRACE}` },
      { traceId: `\uFEFF${TRACE}` },
      { traceId: `${TRACE}x` },
      { traceId: `${TRACE}/spans` },
      { traceId: `../${TRACE}` },
      { traceId: TRACE.replace("-", "%2D") },
      { traceId: `tr_${TRACE}` },
    ])
      expect(() => traceIdOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(TRACE_ID.test(TRACE)).toBe(true);
  });

  const span = {
    id: "s1",
    type: "tool_call",
    name: "sheets.read",
    status: "completed",
    started_at: "2026-12-12T09:16:02Z",
    duration_ms: 0,
    tool_name: "sheets.read",
    hook: { event: "pre_tool_use", decision: "allow", extra: "dropped" },
    input: "never carried",
  };

  it("maps the redacted span summary, carrying each field only in its type", () => {
    const raw = {
      trace: {
        id: TRACE,
        name: "Quote run",
        status: "cancelled",
        stop_reason: "Stopped by budget",
        started_at: "2026-12-12T09:16:00Z",
        ended_at: "2026-12-12T09:16:05Z",
        duration_ms: 5000,
        agent_id: "agent_1",
        channel: "web",
        tokens: { input: 0, output: 12 },
        cost: 0,
        span_count: 2,
        spans: [span, { ...span, id: "s2", parent_id: "s1", provider: "anthropic", model: "m", hook: {} }],
      },
    };
    expect(mapTraceDetail(raw)).toEqual({
      trace: {
        id: TRACE,
        name: "Quote run",
        status: "cancelled",
        stopReason: "Stopped by budget",
        startedAt: "2026-12-12T09:16:00Z",
        endedAt: "2026-12-12T09:16:05Z",
        durationMs: 5000,
        agentId: "agent_1",
        channel: "web",
        tokens: { input: 0, output: 12 },
        cost: 0,
        spanCount: 2,
        spans: [
          {
            id: "s1",
            type: "tool_call",
            name: "sheets.read",
            status: "completed",
            startedAt: "2026-12-12T09:16:02Z",
            durationMs: 0,
            toolName: "sheets.read",
            hook: { event: "pre_tool_use", decision: "allow" },
          },
          {
            id: "s2",
            parentId: "s1",
            type: "tool_call",
            name: "sheets.read",
            status: "completed",
            startedAt: "2026-12-12T09:16:02Z",
            durationMs: 0,
            provider: "anthropic",
            model: "m",
            toolName: "sheets.read",
          },
        ],
      },
    });
  });

  it("leaves out a null or mistyped optional field, and keeps a malformed step in its place as null", () => {
    const raw = {
      trace: {
        id: TRACE,
        name: null,
        status: "running",
        ended_at: null,
        stop_reason: null,
        agent_id: 7,
        duration_ms: Number.NaN,
        cost: "0.1",
        tokens: { input: 1 },
        spans: [{ ...span, duration_ms: "5" }, { ...span, id: undefined }, null, span],
      },
    };
    const mapped = mapTraceDetail(raw) as { trace: Record<string, unknown> };
    expect(Object.keys(mapped.trace).sort()).toEqual(["id", "spans", "status"]);
    expect((mapped.trace.spans as unknown[]).slice(0, 3)).toEqual([null, null, null]);
    expect((mapped.trace.spans as unknown[])[3]).toMatchObject({ id: "s1" });
    // An empty step list is a real answer: a trace with no recorded steps.
    expect(mapTraceDetail({ trace: { id: TRACE, spans: [] } })).toEqual({ trace: { id: TRACE, spans: [] } });
  });

  it("maps an answer without a trace id or a step list to an empty record", () => {
    for (const raw of [null, {}, { trace: null }, { trace: { id: TRACE } }, { trace: { spans: [] } }, { trace: { id: 1, spans: [] } }])
      expect(mapTraceDetail(raw), JSON.stringify(raw)).toEqual({});
  });
});

describe("workspace search", () => {
  it("takes search.query params as the relay's body, refusing anything else before a request", async () => {
    const { workspaceSearchOf } = await import("./client-relay");
    expect(workspaceSearchOf({ q: "  Đà Nẵng ", scopes: ["agents", "tasks"] })).toEqual({ q: "Đà Nẵng", scopes: ["tasks", "agents"] });
    for (const bad of [undefined, { q: "a" }, { q: "ab", scopes: ["messages"] }, { q: "ab", cursor: "c" }, { q: `${" ".repeat(8192)}ab` }])
      expect(() => workspaceSearchOf(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("maps sections fail-closed: unknown scopes dropped, unknown status read as error, malformed results kept as null", async () => {
    const { mapWorkspaceSearch } = await import("./client-relay");
    const hit = {
      id: "doc-1",
      kind: "knowledge_document",
      title: [
        { text: "Báo giá ", match: false },
        { text: "Đà Nẵng", match: true },
      ],
      snippet: [
        { text: "giá phòng", match: false },
        { text: 1, match: true },
        { text: "", match: false },
      ],
      updated_at: "2026-12-15T08:00:00Z",
      open: { path: "a/b.md", scope: "shared", n: 3 },
    };
    expect(
      mapWorkspaceSearch({
        sections: [
          {
            scope: "knowledge",
            status: "ok",
            total: 1200,
            total_capped: true,
            next_cursor: "c1",
            results: [hit, { id: "x", kind: "task", title: [] }, null],
          },
          { scope: "messages", status: "ok", total: 1, total_capped: false, results: [hit] },
          { scope: "tasks", status: "mystery", total: 3, total_capped: false, results: [hit] },
          { scope: "team_tasks", status: "forbidden", total: 9, total_capped: "yes", next_cursor: "c2", results: [hit] },
          {
            scope: "agents",
            status: "partial",
            total: -1,
            total_capped: false,
            results: [{ ...hit, kind: "agent", open: { agent_key: "sales" } }],
          },
          { scope: "agents", status: "ok", total: 1, total_capped: false, results: [] },
        ],
      }),
    ).toEqual({
      sections: [
        {
          scope: "knowledge",
          status: "ok",
          total: 1200,
          totalCapped: true,
          nextCursor: "c1",
          results: [
            {
              id: "doc-1",
              kind: "knowledge_document",
              title: [
                { text: "Báo giá ", match: false },
                { text: "Đà Nẵng", match: true },
              ],
              snippet: [{ text: "giá phòng", match: false }],
              updatedAt: "2026-12-15T08:00:00Z",
              open: { path: "a/b.md", scope: "shared" },
            },
            null,
            null,
          ],
        },
        { scope: "tasks", status: "error", total: 0, totalCapped: false, results: [] },
        { scope: "team_tasks", status: "forbidden", total: 0, totalCapped: false, results: [] },
        {
          scope: "agents",
          status: "partial",
          total: 0,
          totalCapped: false,
          results: [expect.objectContaining({ kind: "agent", open: { agent_key: "sales" } })],
        },
      ],
    });
    expect(mapWorkspaceSearch({ sections: [] })).toEqual({ sections: [] });
    for (const raw of [null, {}, { sections: "x" }, { results: [] }]) expect(mapWorkspaceSearch(raw)).toEqual({});
  });

  it("keeps segments as plain text: bidi formatting removed, controls shown as spaces, markup untouched", async () => {
    const { mapWorkspaceSearch } = await import("./client-relay");
    const results = (title: unknown[], snippet: unknown[] = []) =>
      mapWorkspaceSearch({
        sections: [{ scope: "tasks", status: "ok", total: 1, total_capped: false, results: [{ id: "t", kind: "task", title, snippet }] }],
      }).sections?.[0]?.results;
    expect(
      results(
        [
          { text: "invoice\u202efdp", match: true },
          { text: ".exe\u2066\u200f", match: false },
        ],
        [
          { text: "line one\nline\ttwo\u0085", match: false },
          { text: "<img src=x onerror=alert(1)>", match: true },
          { text: "\u202e\u200b", match: true },
        ],
      ),
    ).toEqual([
      expect.objectContaining({
        title: [
          { text: "invoicefdp", match: true },
          { text: ".exe", match: false },
        ],
        snippet: [
          { text: "line one line two ", match: false },
          { text: "<img src=x onerror=alert(1)>", match: true },
        ],
      }),
    ]);
    // Emoji and scripts that need the zero-width joiners keep them.
    expect(results([{ text: "👩\u200d💻 dev", match: true }])?.[0]?.title).toEqual([{ text: "👩\u200d💻 dev", match: true }]);
    // A title with nothing left to show is unreadable, not a blank row.
    expect(
      results([
        { text: "\u202e\u200f", match: true },
        { text: " \n", match: false },
      ]),
    ).toEqual([null]);
  });

  it("opens each kind where this app shows it, never guessing a missing target", async () => {
    const { searchResultTarget } = await import("./client-relay");
    const doc = "0b6c1f2a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
    const task = "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";
    const team = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
    expect(searchResultTarget({ id: doc, kind: "knowledge_document" })).toBe(`/knowledge/${doc}`);
    expect(searchResultTarget({ id: task, kind: "task", open: { status: "running" } })).toBe(`/tasks/${task}`);
    expect(searchResultTarget({ id: task, kind: "team_task", open: { team_id: team } })).toBe(`/tasks/${task}?team=${team}`);
    expect(searchResultTarget({ id: task, kind: "team_task" })).toBeNull();
    // An id the opened screen would not read opens nothing, rather than a different page.
    expect(searchResultTarget({ id: "d/1", kind: "knowledge_document" })).toBeNull();
    expect(searchResultTarget({ id: "t1", kind: "task" })).toBeNull();
    expect(searchResultTarget({ id: task, kind: "team_task", open: { team_id: "team 1" } })).toBeNull();
    expect(searchResultTarget({ id: "../x", kind: "team_task", open: { team_id: team } })).toBeNull();
    // An agent opens by its key, not by the result's id.
    expect(searchResultTarget({ id: "0b6c-uuid", kind: "agent", open: { agent_key: "sales-bot" } })).toBe("/agents/sales-bot");
    expect(searchResultTarget({ id: "0b6c-uuid", kind: "agent" })).toBeNull();
    expect(searchResultTarget({ id: "0b6c-uuid", kind: "agent", open: { agent_key: "../x" } })).toBeNull();
    expect(searchResultTarget({ id: "m1", kind: "message" })).toBeNull();
  });
});
