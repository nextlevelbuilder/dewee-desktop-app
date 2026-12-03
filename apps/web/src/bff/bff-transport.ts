/**
 * The web transport over the BFF relay. Only the client methods the first-party client
 * contract serves are mapped (agents, own sessions, history, send with streaming, stop);
 * every other method is refused here as unsupported, and the matching features are
 * gated in the capabilities. Relay shapes (snake_case) are translated to the Gateway
 * shapes the shared screens read by `@dewee/core` `client-relay`, as on desktop.
 */
import {
  AGENT_KEY,
  ClientError,
  type ClientMethod,
  type ConnectionState,
  chatErrorShape,
  Emitter,
  type HistoryPage,
  mapAgents,
  mapSessionsPage,
  type RelayFrame,
  type RelayTurn,
  type RequestOptions,
  RpcError,
  readHistory,
  relayPosition,
  SESSIONS_PAGE,
  sessionKeySegment,
  type Transport,
  takeFrame,
} from "@dewee/core";
import type { BffClient } from "./bff-client";

/** The largest conversation list offset the BFF reads. */
const MAX_OFFSET = 1_000_000;

export interface WorkspaceSource {
  workspaceId(): string | null;
  getSession(): { status: "signed-in" | "signed-out" };
  /**
   * Reads the workspace again when start-up could not; resolves null when none is open and
   * rejects when the list could not be read. A `fresh` read skips the BFF's short cache.
   */
  ensureWorkspace?(fresh?: boolean): Promise<string | null>;
}

export { mapHistory } from "@dewee/core";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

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

/** Splits a server-sent event stream into frames with JSON data; malformed frames are skipped. */
async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<RelayFrame> {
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
   * The open workspace's capability read (`/capabilities`): what this sign-in may use there.
   * Advisory only; the capability map is built from it, and every route still re-checks. A
   * `fresh` read (a person's Try again) reads the workspace list past the BFF's short cache.
   */
  async readCapabilities(signal?: AbortSignal, fresh = false): Promise<unknown> {
    const res = await this.client.call("GET", `${await this.workspacePath(fresh)}/capabilities`, undefined, signal);
    // Decided by content type: a page (a body that is not JSON) says the route is missing. A JSON
    // body that does not parse (cut off) and an empty body are failed reads, never a missing route.
    const json = /^application\/json\b/i.test(res.headers.get("content-type") ?? "");
    const text = await res.text();
    const unexpected = (relayCode?: string) =>
      new ClientError("unexpected-answer", {
        code: "UNAVAILABLE",
        message: "The server gave an unexpected answer.",
        ...(relayCode ? { details: { relayCode } } : {}),
      });
    if (!text.trim()) throw unexpected();
    if (!json) throw unexpected("not_json");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw unexpected();
    }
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
        const offset = relayPosition(p.cursor, MAX_OFFSET) ?? 0;
        const query = `?limit=${SESSIONS_PAGE}${offset ? `&offset=${offset}` : ""}`;
        const raw = await this.client.json("GET", `${await this.workspacePath(fresh)}/sessions${query}`, undefined, signal);
        return mapSessionsPage(raw, offset, MAX_OFFSET) as T;
      }
      case "chat.history":
        return (await this.history(p, options)) as T;
      case "chat.send":
        return (await this.send(p)) as T;
      case "chat.session.status": {
        // The relay answers `{running, run_id}`; `parseRunStatus` reads it as it comes.
        const segment = sessionKeySegment(p.sessionKey);
        if (!segment) throw invalid("A conversation is required.");
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/sessions/${segment}/status`, undefined, signal)) as T;
      }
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

  /** One read of a conversation's history (`readHistory`), each relay read a BFF request. */
  private async history(p: Params, { signal, fresh }: RequestOptions): Promise<HistoryPage> {
    if (!p.sessionKey) throw invalid("A conversation is required.");
    const sessionKey = p.sessionKey;
    // Positions are checked before the workspace is read, as each read would refuse them.
    relayPosition(p.before);
    relayPosition(p.since);
    const path = `${await this.workspacePath(fresh)}/chat/history`;
    return readHistory({ before: p.before, since: p.since }, (cursor, limit) =>
      this.client.json("POST", path, { session_key: sessionKey, cursor, limit }, signal),
    );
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
    const ctx: RelayTurn = { agentId: p.agentId, sessionKey: p.sessionKey };
    // An aborted stream delivers nothing more, even frames already read: the page that
    // stopped it (signed out, or its account ended) must not show them.
    const pump = async (first?: RelayFrame) => {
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
    let first: IteratorResult<RelayFrame>;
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
      throw new RpcError(chatErrorShape(first.value.data));
    }
    void pump(first.value);
    return { runId: ctx.runId };
  }

  /** Emits one frame; true when it ended the run. */
  private emit(frame: RelayFrame, ctx: RelayTurn): boolean {
    const { event, ended } = takeFrame(frame, ctx);
    if (event) this.agentEvents.emit(event);
    return ended;
  }
}
