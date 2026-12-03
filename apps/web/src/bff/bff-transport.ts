/**
 * The web transport over the BFF relay. Only the client methods the first-party client
 * contract serves are mapped (agents, own sessions, history, send with streaming, stop);
 * every other method is refused here as unsupported, and the matching features are
 * gated in the capabilities. Relay shapes (snake_case) are translated to the Gateway
 * shapes the shared screens read.
 */
import { ClientError, type ClientMethod, type ConnectionState, Emitter, type RequestOptions, RpcError, type Transport } from "@dewee/core";
import type { BffClient } from "./bff-client";

const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** History is a follow log indexed from 0; one read returns at most this many entries. */
const HISTORY_PAGE = 200;
const PAST_END = "999999999";
/** An older page that shows nothing (only tool or server-written turns) reads further back, this many times at most. */
const OLDER_READS = 5;
/** The relay's sessions page size and largest offset. */
const SESSIONS_PAGE = 50;
const MAX_OFFSET = 1_000_000;
/** A history position as the relay takes it. */
const CURSOR = /^\d{1,9}$/;

export interface WorkspaceSource {
  workspaceId(): string | null;
  getSession(): { status: "signed-in" | "signed-out" };
  /**
   * Reads the workspace again when start-up could not; resolves null when none is open and
   * rejects when the list could not be read. A `fresh` read skips the BFF's short cache.
   */
  ensureWorkspace?(fresh?: boolean): Promise<string | null>;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const list = (v: unknown, key: string): unknown[] => (isRec(v) && Array.isArray(v[key]) ? (v[key] as unknown[]) : []);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/**
 * The client relay cannot start an empty conversation yet (nextlevelbuilder/dewee#3376):
 * a send needs an existing conversation of this member.
 */
const newConversationUnavailable = () =>
  new ClientError("new-conversation-unavailable", {
    code: "METHOD_NOT_FOUND",
    message: "Starting a new conversation isn't available in Dewee Chat on the web yet.",
    details: { relayCode: "new_conversation_unavailable" },
  });

interface Params {
  agentId?: string;
  sessionKey?: string;
  message?: string;
  /** `chat.history`: read the page that ends right before this position. */
  before?: string;
  /** `chat.history`: read from this position to the newest message. */
  since?: string;
  /** `sessions.list`: the `nextCursor` of the previous page. */
  cursor?: string;
}

function params(v: unknown): Params {
  if (!isRec(v)) return {};
  return {
    agentId: str(v.agentId),
    sessionKey: str(v.sessionKey),
    message: str(v.message),
    before: str(v.before),
    since: str(v.since),
    cursor: str(v.cursor),
  };
}

/** A position this transport handed out; anything else is refused, never guessed. */
function position(v: string | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (v === undefined) return undefined;
  if (!CURSOR.test(v) || Number(v) > max) throw invalid("The position to read from is not valid.");
  return Number(v);
}

/** A whole, non-negative number from the relay (a number or its digits), or undefined. */
function count(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && CURSOR.test(v) ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function mapAgents(raw: unknown): { agents: Record<string, unknown>[] } {
  return {
    agents: list(raw, "agents").flatMap((a) =>
      isRec(a) && str(a.key) ? [{ id: a.key, key: a.key, name: str(a.name), status: str(a.status), isSuper: a.is_super === true }] : [],
    ),
  };
}

/**
 * One page of sessions read at `offset`. `nextCursor` reads the next page. It is offered
 * only when the relay's `total` says rows remain past this page (rows counted before any is
 * dropped here), never when the total is missing or the page came back empty.
 */
export function mapSessionsPage(raw: unknown, offset: number): { sessions: Record<string, unknown>[]; nextCursor?: string } {
  const read = list(raw, "sessions").length;
  const total = isRec(raw) ? count(raw.total) : undefined;
  const next = offset + read;
  const more = read > 0 && total !== undefined && next < total && next <= MAX_OFFSET;
  return { ...mapSessions(raw), ...(more ? { nextCursor: String(next) } : {}) };
}

export function mapSessions(raw: unknown): { sessions: Record<string, unknown>[] } {
  return {
    sessions: list(raw, "sessions").flatMap((s) =>
      isRec(s) && str(s.key)
        ? [{ key: s.key, agentId: str(s.agent_key), title: str(s.title), updatedAt: str(s.updated_at), messageCount: s.message_count }]
        : [],
    ),
  };
}

/** Server-written turns (`injected`) are never shown as something a person or agent said. */
/**
 * A turn without text (an agent turn that only used tools, say) is dropped here, as the screen
 * would drop it, so a page counts as showing something only when it does. A row without an id
 * gets one from its log position (`start` is the position of the page's first row), which
 * stays the same on every read, so pages never collide.
 */
export function mapHistory(raw: unknown, start?: number): { messages: Record<string, unknown>[] } {
  return {
    messages: list(raw, "messages").flatMap((m, i) => {
      if (!isRec(m) || m.injected === true || (m.role !== "user" && m.role !== "assistant")) return [];
      const content = str(m.content);
      if (!content) return [];
      const id = str(m.id) ?? (start === undefined ? undefined : `p${start + i}`);
      return [{ id, role: m.role, content, createdAt: str(m.created_at) }];
    }),
  };
}

/** A history answer: its messages, the position to read older ones from, and whether the log was reset. */
interface HistoryPage {
  messages: Record<string, unknown>[];
  before?: string;
  reset?: true;
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/** Splits a server-sent event stream into frames with JSON data; malformed frames are skipped. */
export async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!data.length) continue;
        try {
          const parsed: unknown = JSON.parse(data.join("\n"));
          if (isRec(parsed)) yield { event, data: parsed };
        } catch {
          // Not JSON: not a frame this client understands.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Translates one relay stream frame to the `agent` event the conversation screens follow. */
export function toAgentEvent(frame: Frame, ctx: { agentId: string; sessionKey: string; runId?: string }): Record<string, unknown> | null {
  const base = { runId: ctx.runId, agentId: ctx.agentId, sessionKey: ctx.sessionKey };
  const d = frame.data;
  const tool = isRec(d.tool_call) ? d.tool_call : {};
  switch (frame.event) {
    case "chat.started":
      return { ...base, type: "run.started", runId: str(d.run_id) ?? ctx.runId };
    case "message.delta":
      return { ...base, type: "chunk", payload: { content: str(d.delta) ?? "" } };
    case "thinking.delta":
      return { ...base, type: "thinking" };
    case "reasoning.activity":
      return { ...base, type: "activity" };
    case "tool.call.started":
      return { ...base, type: "tool.call", payload: { id: str(tool.id), name: str(tool.name) } };
    case "tool.call.completed":
    case "tool.call.error":
      return { ...base, type: "tool.result", payload: { id: str(tool.id), name: str(tool.name) } };
    case "message.completed": {
      const message = isRec(d.message) ? d.message : {};
      return { ...base, type: "run.completed", payload: { content: str(message.content) ?? "" } };
    }
    case "chat.error":
      return { ...base, type: "run.failed", payload: { message: str(d.message) ?? "", code: str(d.code) } };
    case "chat.stopped":
      return { ...base, type: "run.cancelled" };
    default:
      return null;
  }
}

const TERMINAL = new Set(["message.completed", "chat.error", "chat.stopped"]);

export class BffTransport implements Transport {
  readonly kind = "web" as const;
  private readonly states = new Emitter<ConnectionState>();
  private readonly agentEvents = new Emitter<unknown>();
  private readonly streams = new Set<AbortController>();
  private current: ConnectionState;

  constructor(
    private readonly client: BffClient,
    private readonly source: WorkspaceSource,
  ) {
    this.current = source.getSession().status === "signed-in" ? "connected" : "signed-out";
  }

  /** Stops reading every answer still streaming. */
  abortStreams(): void {
    for (const c of this.streams) c.abort();
    this.streams.clear();
  }

  /** Follows the session: called by the adapter before it notifies the app. */
  sessionChanged(signedIn: boolean): void {
    this.abortStreams();
    const next: ConnectionState = signedIn ? "connected" : "signed-out";
    if (next === this.current) return;
    this.current = next;
    this.states.emit(next);
  }

  state(): ConnectionState {
    return this.current;
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    return this.states.on(listener);
  }

  subscribe(event: string, listener: (payload: unknown) => void): () => void {
    return event === "agent" ? this.agentEvents.on(listener) : () => {};
  }

  dispose(): void {
    this.sessionChanged(false);
    this.states.clear();
    this.agentEvents.clear();
  }

  /**
   * The open workspace's path. The workspace read is shared by every request waiting on it
   * and has its own deadline, so a caller's signal never cancels it.
   */
  private async workspacePath(fresh = false): Promise<string> {
    if (this.current !== "connected") throw new ClientError("sign-in", { code: "UNAUTHENTICATED", message: "Sign in to continue." });
    const ws = this.source.workspaceId() ?? (await this.source.ensureWorkspace?.(fresh)) ?? null;
    // Retryable: a workspace can open for this member at any time (one still being set up),
    // and a Retry press reads the list again past the BFF's short "none open" cache.
    if (!ws)
      throw new ClientError("no-workspace", {
        code: "NOT_FOUND",
        message: "No workspace is open.",
        retryable: true,
        details: { relayCode: "no_workspace" },
      });
    return `/bff/api/workspaces/${encodeURIComponent(ws)}`;
  }

  /**
   * Reads take the caller's `signal`, which cancels their `fetch`, and its `fresh` flag. A
   * side effect (send, stop) takes neither: once sent it cannot be withdrawn.
   */
  async request<T = unknown>(method: ClientMethod, raw?: unknown, options: RequestOptions = {}): Promise<T> {
    const p = params(raw);
    const { signal, fresh } = options;
    switch (method) {
      case "agents.list":
        return mapAgents(await this.client.json("GET", `${await this.workspacePath(fresh)}/agents`, undefined, signal)) as T;
      case "sessions.list": {
        const offset = position(p.cursor, MAX_OFFSET) ?? 0;
        const query = `?limit=${SESSIONS_PAGE}${offset ? `&offset=${offset}` : ""}`;
        const raw = await this.client.json("GET", `${await this.workspacePath(fresh)}/sessions${query}`, undefined, signal);
        return mapSessionsPage(raw, offset) as T;
      }
      case "chat.history":
        return (await this.history(p, options)) as T;
      case "chat.send":
        return (await this.send(p)) as T;
      case "chat.abort": {
        if (!p.sessionKey) throw invalid("A conversation is required.");
        const body: Record<string, string> = { session_key: p.sessionKey };
        if (p.agentId && AGENT_KEY.test(p.agentId)) body.agent_key = p.agentId;
        return (await this.client.json("POST", `${await this.workspacePath()}/chat/abort`, body)) as T;
      }
      default:
        throw new ClientError("not-on-web", { code: "METHOD_NOT_FOUND", message: "This is not available in Dewee Chat on the web yet." });
    }
  }

  /**
   * One read of a conversation's history. The answer's `before` is the log position of its
   * first entry, absent at the start of the log. Passed back as `before` it reads the page
   * right before; as `since` it reads from that same start to the newest entry, so a page
   * shown above never drifts apart from the newest ones. A `since` past the end of the log
   * (the log was reset) reads the newest page instead and says so with `reset`.
   */
  private async history(p: Params, { signal, fresh }: RequestOptions): Promise<HistoryPage> {
    if (!p.sessionKey) throw invalid("A conversation is required.");
    const sessionKey = p.sessionKey;
    const before = position(p.before);
    const since = position(p.since);
    const path = `${await this.workspacePath(fresh)}/chat/history`;
    const read = (cursor: number | string, limit: number) =>
      this.client.json("POST", path, { session_key: sessionKey, cursor: String(cursor), limit }, signal);
    const from = (start: number) => (start > 0 ? { before: String(start) } : {});

    if (before !== undefined) {
      // Read back until a page shows something, the log starts, or the bound is reached.
      for (let end = before, reads = 1; end > 0; reads++) {
        const start = Math.max(0, end - HISTORY_PAGE);
        const page = await read(start, end - start);
        if (isRec(page) && page.reset === true) return { messages: [], reset: true };
        const { messages } = mapHistory(page, start);
        if (messages.length || start === 0 || reads >= OLDER_READS) return { messages, ...from(start) };
        end = start;
      }
      return { messages: [] };
    }

    // Ask past the end to learn the log length.
    const probe = await read(PAST_END, 1);
    const length = isRec(probe) ? count(probe.next_cursor) : undefined;
    if (length === undefined) {
      // An unreadable length is a failed read, not a reset: earlier pages shown stay, and
      // reading again may work.
      if (since !== undefined)
        throw new ClientError("unexpected-answer", {
          code: "UNAVAILABLE",
          message: "The server gave an unexpected answer.",
          retryable: true,
        });
      // Without a length the newest page is unknown: read from the start and offer nothing older.
      return mapHistory(await read(0, HISTORY_PAGE), 0);
    }
    const newest = async (): Promise<HistoryPage> => {
      const start = Math.max(0, length - HISTORY_PAGE);
      return { ...mapHistory(await read(start, HISTORY_PAGE), start), ...from(start) };
    };
    if (since === undefined) return newest();
    if (since > length) return { ...(await newest()), reset: true };

    const messages: Record<string, unknown>[] = [];
    for (let cursor = since; cursor < length; ) {
      const page = await read(cursor, HISTORY_PAGE);
      if (isRec(page) && page.reset === true) return { ...(await newest()), reset: true };
      messages.push(...mapHistory(page, cursor).messages);
      const next = isRec(page) ? count(page.next_cursor) : undefined;
      // Stop on an answer that does not move forward rather than read the same page again.
      if (next === undefined || next <= cursor) break;
      cursor = next;
    }
    return { messages, ...from(since) };
  }

  /**
   * Sends a message and streams the answer on the `agent` channel. Resolves once the run
   * started (the message was accepted); fails when the server refused it before that.
   */
  private async send(p: Params): Promise<{ runId?: string }> {
    if (!p.agentId || !AGENT_KEY.test(p.agentId) || !p.message) throw invalid("A message and an agent are required.");
    if (!p.sessionKey) throw newConversationUnavailable();
    const path = `${await this.workspacePath()}/chat/stream`;
    const controller = new AbortController();
    this.streams.add(controller);
    let res: Response;
    try {
      res = await this.client.call(
        "POST",
        path,
        { agent_key: p.agentId, session_key: p.sessionKey, message: p.message },
        controller.signal,
      );
    } catch (error) {
      this.streams.delete(controller);
      throw error;
    }
    if (!res.body) {
      this.streams.delete(controller);
      throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    }
    const frames = readFrames(res.body);
    const ctx: { agentId: string; sessionKey: string; runId?: string } = { agentId: p.agentId, sessionKey: p.sessionKey };
    // An aborted stream delivers nothing more, even frames already read: the page that
    // stopped it (signed out, or its account ended) must not show them.
    const pump = async (first?: Frame) => {
      let ended = false;
      try {
        if (first && !controller.signal.aborted) ended = this.emit(first, ctx);
        while (!ended && !controller.signal.aborted) {
          const next = await frames.next();
          if (next.done || controller.signal.aborted) break;
          ended = this.emit(next.value, ctx);
        }
      } catch {
        // The connection dropped; reported below as an interrupted answer unless it was stopped here.
      } finally {
        this.streams.delete(controller);
        if (!ended && !controller.signal.aborted) {
          this.agentEvents.emit({ ...ctx, type: "run.failed", payload: { message: "The answer was interrupted." } });
        }
      }
    };

    // Wait for the run to start: an error before it means the message was not accepted.
    let first: IteratorResult<Frame>;
    try {
      first = await frames.next();
    } catch {
      this.streams.delete(controller);
      throw new ClientError("unreadable-answer", { code: "UNAVAILABLE", message: "The answer could not be read." });
    }
    if (first.done) {
      this.streams.delete(controller);
      throw new ClientError("closed-early", { code: "UNAVAILABLE", message: "The server closed the answer early." });
    }
    if (first.value.event === "chat.error") {
      this.streams.delete(controller);
      const d = first.value.data;
      const retryAfter = typeof d.retry_after_seconds === "number" ? d.retry_after_seconds : undefined;
      throw new RpcError({
        code: str(d.code) === "rate_limited" ? "RATE_LIMITED" : "UNAVAILABLE",
        message: str(d.message) ?? "",
        details: { relayCode: str(d.code) ?? "", recoveryAction: str(d.recovery_action) ?? "" },
        retryAfterMs: retryAfter !== undefined ? retryAfter * 1000 : undefined,
      });
    }
    void pump(first.value);
    return { runId: ctx.runId };
  }

  /** Emits one frame; true when it ended the run. */
  private emit(frame: Frame, ctx: { agentId: string; sessionKey: string; runId?: string }): boolean {
    if (frame.event === "chat.started") {
      ctx.runId = str(frame.data.run_id) ?? ctx.runId;
      const key = str(frame.data.session_key);
      if (key) ctx.sessionKey = key;
    }
    const event = toAgentEvent(frame, ctx);
    if (event) this.agentEvents.emit(event);
    return TERMINAL.has(frame.event);
  }
}
