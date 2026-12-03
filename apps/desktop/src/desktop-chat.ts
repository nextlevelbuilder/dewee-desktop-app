/**
 * The conversation methods of the desktop transport, over the native host's client relay.
 * The host holds the credentials and makes every request; this module only translates
 * the relay's answers to the Gateway shapes the shared screens read (the same ones the
 * web transport returns) and delivers a chat turn's events on the `agent` channel.
 */

import type { SignInSession } from "@dewee/app-core";
import {
  AGENT_KEY,
  ClientError,
  type ClientMethod,
  chatErrorShape,
  Emitter,
  HISTORY_PAGE,
  HISTORY_PAST_END,
  mapAgents,
  mapHistory,
  mapSessions,
  newestHistoryCursor,
  type RelayTurn,
  type RequestOptions,
  RpcError,
  relayFrame,
  takeFrame,
} from "@dewee/core";
import type { ClientRelay, StreamFrame } from "./desktop-session";

/** The methods this module serves; every other method stays unavailable on desktop. */
export const DESKTOP_CHAT_METHODS: ReadonlySet<ClientMethod> = new Set<ClientMethod>([
  "agents.list",
  "sessions.list",
  "chat.history",
  "chat.send",
  "chat.abort",
]);

/** Conversations a list asks for; the host defaults to fewer. */
const SESSIONS_PAGE = 50;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/** The client relay cannot start an empty conversation yet: a send needs an existing one. */
const newConversationUnavailable = () =>
  new ClientError("new-conversation-unavailable", {
    code: "METHOD_NOT_FOUND",
    message: "Starting a new conversation isn't available in Dewee Desktop yet.",
    details: { relayCode: "new_conversation_unavailable" },
  });

const noWorkspace = () =>
  new ClientError("no-workspace", {
    code: "NOT_FOUND",
    message: "No workspace is open.",
    // A workspace can open for this member at any time (one still being set up).
    retryable: true,
    details: { relayCode: "no_workspace" },
  });

const closedEarly = () => new ClientError("closed-early", { code: "UNAVAILABLE", message: "The server closed the answer early." });

/** The session changed while a send or stop waited for its workspace: nothing went out. */
const accountChanged = () => new RpcError({ code: "ACCOUNT_CHANGED", message: "The account changed before this was sent. Nothing was sent." });

/**
 * Codes the host ends a turn with when its session changed. The turn says nothing more
 * when the WebView saw that change too; otherwise (the host only re-published the same
 * account) it ends as interrupted, so the screen is not left waiting.
 */
const SESSION_ENDS: ReadonlySet<string> = new Set(["ACCOUNT_CHANGED", "UNAUTHENTICATED"]);

function params(v: unknown): { agentId?: string; sessionKey?: string; message?: string } {
  if (!isRec(v)) return {};
  return { agentId: str(v.agentId), sessionKey: str(v.sessionKey), message: str(v.message) };
}

/**
 * The first workspace in a relay list this member can open now (active or ready), as the
 * host picks at sign-in and the web app does. One still being set up is not used.
 */
function pickWorkspace(raw: unknown): string | null {
  const list = isRec(raw) && Array.isArray(raw.workspaces) ? raw.workspaces.filter(isRec) : [];
  const pick = list.find((w) => (w.status === "active" || w.status === "ready") && str(w.id));
  return str(pick?.id) ?? null;
}

export interface DesktopChat {
  request<T>(method: ClientMethod, params: unknown, options: RequestOptions): Promise<T>;
  /** Follow the `agent` channel. */
  onAgent(listener: (payload: unknown) => void): () => void;
  /** The session changed: every running turn stops delivering, and says nothing more. */
  cut(): void;
  dispose(): void;
}

/**
 * `session` is the session the WebView last saw; `refresh` asks the host for it again,
 * applying any change (and so cutting running turns) before it resolves.
 */
export function createDesktopChat(relay: ClientRelay, session: () => SignInSession, refresh: () => Promise<void>): DesktopChat {
  const agentEvents = new Emitter<unknown>();
  const turns = new Set<{ cut: boolean }>();
  /** A workspace read for a session whose account has none, kept for that session. */
  let listed: { session: SignInSession; id: string } | null = null;

  /**
   * The workspace requests go to: the account's, else the first ready one the relay lists.
   * A side effect passes no signal.
   */
  const workspace = async (signal?: AbortSignal): Promise<string> => {
    const current = session();
    if (current.status !== "signed-in") throw new ClientError("sign-in", { code: "UNAUTHENTICATED", message: "Sign in to continue." });
    const own = current.account.workspace?.id;
    if (own) return own;
    if (listed?.session === current) return listed.id;
    const id = pickWorkspace(await relay.workspaces({ signal }));
    if (!id) throw noWorkspace();
    if (session() === current) listed = { session: current, id };
    return id;
  };

  const history = async (sessionKey: string | undefined, signal?: AbortSignal) => {
    if (!sessionKey) throw invalid("A conversation is required.");
    const workspaceId = await workspace(signal);
    // Ask past the end to learn the log length, then read the newest page. Paging back
    // through older pages is not offered on desktop yet.
    const probe = await relay.history({ workspaceId, sessionKey, cursor: HISTORY_PAST_END, limit: 1 }, { signal });
    const cursor = newestHistoryCursor(probe);
    return mapHistory(await relay.history({ workspaceId, sessionKey, cursor, limit: HISTORY_PAGE }, { signal }));
  };

  /**
   * The workspace for a side effect, as long as the session is still the one the request
   * was made in: a session change while the list was read means nothing is sent.
   */
  const sideEffectWorkspace = async (): Promise<string> => {
    const before = session();
    const id = await workspace();
    if (session() !== before) throw accountChanged();
    return id;
  };

  /**
   * Sends a message and delivers the answer on the `agent` channel. Resolves once the run
   * started (the message was accepted); fails when the server refused it before that, or
   * when no answer came, in which case the outcome is unknown and the turn is never resent.
   */
  const send = async (p: ReturnType<typeof params>): Promise<{ runId?: string }> => {
    if (!p.agentId || !AGENT_KEY.test(p.agentId) || !p.message) throw invalid("A message and an agent are required.");
    if (!p.sessionKey) throw newConversationUnavailable();
    const { agentId, sessionKey, message } = p;
    const workspaceId = await sideEffectWorkspace();
    const turn = { cut: false };
    const ctx: RelayTurn = { agentId, sessionKey };
    turns.add(turn);
    return new Promise((resolve, reject) => {
      let started = false;
      let ended = false;
      const onFrame = (value: StreamFrame) => {
        const frame = relayFrame(value);
        if (!frame || turn.cut || ended) return;
        if (!started && frame.event === "chat.error") {
          started = ended = true;
          reject(new RpcError(chatErrorShape(frame.data)));
          return;
        }
        const taken = takeFrame(frame, ctx);
        ended = taken.ended;
        if (taken.event) agentEvents.emit(taken.event);
        if (!started) {
          started = true;
          resolve({ runId: ctx.runId });
        }
      };
      const finish = async (error?: unknown) => {
        // The turn has settled: a frame that still arrives is not delivered.
        const wasEnded = ended;
        ended = true;
        if (!started) {
          turns.delete(turn);
          started = true;
          reject(error ?? closedEarly());
          return;
        }
        if (!wasEnded && !turn.cut && error instanceof RpcError && SESSION_ENDS.has(error.code)) {
          // Learn whether the session really changed; if it did, the turn was cut meanwhile.
          await refresh().catch(() => undefined);
        }
        turns.delete(turn);
        if (wasEnded || turn.cut) return;
        agentEvents.emit({ ...ctx, type: "run.failed", payload: { message: "The answer was interrupted." } });
      };
      void relay.stream({ workspaceId, message, agentKey: agentId, sessionKey }, onFrame).then(
        () => finish(),
        (error: unknown) => finish(error),
      );
    });
  };

  function cut() {
    for (const turn of turns) turn.cut = true;
    turns.clear();
    listed = null;
  }

  return {
    async request<T>(method: ClientMethod, raw: unknown, { signal }: RequestOptions): Promise<T> {
      const p = params(raw);
      switch (method) {
        case "agents.list":
          return mapAgents(await relay.agents(await workspace(signal), { signal })) as T;
        case "sessions.list":
          return mapSessions(await relay.sessions({ workspaceId: await workspace(signal), limit: SESSIONS_PAGE }, { signal })) as T;
        case "chat.history":
          return (await history(p.sessionKey, signal)) as T;
        case "chat.send":
          return (await send(p)) as T;
        case "chat.abort": {
          if (!p.sessionKey) throw invalid("A conversation is required.");
          const agentKey = p.agentId && AGENT_KEY.test(p.agentId) ? p.agentId : undefined;
          const workspaceId = await sideEffectWorkspace();
          return (await relay.abort({ workspaceId, sessionKey: p.sessionKey, ...(agentKey ? { agentKey } : {}) })) as T;
        }
        default:
          throw new RpcError({ code: "NOT_IMPLEMENTED", message: `${method} is not available in this app yet` });
      }
    },
    onAgent: (listener) => agentEvents.on(listener),
    cut,
    dispose() {
      cut();
      agentEvents.clear();
    },
  };
}
