import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useConnectionState, useRuntime } from "../../runtime";
import { useSession } from "../../shell/session";
import { type ChatState, chatReducer, classifySendFailure, initialChatState, isRunActive, visibleMessages } from "./chat-reducer";
import { parseAgentEvent, parseHistory } from "./parse";
import type { ChatMessage } from "./types";

export interface ChatTarget {
  agentId: string;
  sessionKey: string;
  /** Display name for replies from `agentId`. */
  agentName: string;
  /** Names for other agents that may reply in the same conversation (rooms). */
  agentNames?: Record<string, string>;
}

const RECONCILE_WINDOW_MS = 60_000;

function newClientId(): string {
  return `c-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

/** Reads `chat.session.status` defensively: `{status:"running", runId}` or `{running:true}`. */
function runningRun(v: unknown): { runId?: string } | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r.status !== "running" && r.running !== true) return null;
  return { runId: typeof r.runId === "string" ? r.runId : undefined };
}

/**
 * One agent conversation over Gateway RPC v3: history through TanStack Query, streaming
 * through the `agent` event channel, plus an on-device outbox. Messages typed while
 * offline are queued and sent once connected; a send whose outcome is unknown is
 * reconciled against history before it is ever sent again.
 */
export function useChatSession(target: ChatTarget | null) {
  const { transport } = useRuntime();
  const me = useSession((s) => s.user);
  const connection = useConnectionState();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [stopError, setStopError] = useState(false);
  const stateRef = useRef<ChatState>(state);
  stateRef.current = state;
  const inflight = useRef(new Set<string>());
  /** Agent addressed by each outgoing message (rooms route @mentions), reused on retry. */
  const routedTo = useRef(new Map<string, string>());
  const agentId = target?.agentId;
  const sessionKey = target?.sessionKey;

  const history = useQuery({
    queryKey: ["chat.history", agentId, sessionKey],
    queryFn: async () => parseHistory(await transport.request("chat.history", { agentId, sessionKey }), me?.id),
    enabled: !!agentId && !!sessionKey,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new conversation starts from a clean slate
  useEffect(() => {
    dispatch({ type: "reset" });
    setStopError(false);
    inflight.current.clear();
    routedTo.current.clear();
  }, [agentId, sessionKey]);

  useEffect(() => {
    if (history.data) dispatch({ type: "history", messages: history.data });
  }, [history.data]);

  // Resume an in-flight run (reload, second device) so Stop and progress stay available.
  useEffect(() => {
    if (!agentId || !sessionKey) return;
    let cancelled = false;
    transport
      .request("chat.session.status", { agentId, sessionKey })
      .then((v) => {
        const run = runningRun(v);
        if (!cancelled && run) dispatch({ type: "resume", runId: run.runId });
      })
      .catch(() => {
        // Status is an optional enhancement; history and streaming still work without it.
      });
    return () => {
      cancelled = true;
    };
  }, [transport, agentId, sessionKey]);

  const nameFor = useRef<(id?: string) => string>(() => "");
  nameFor.current = (id?: string) => (id && target?.agentNames?.[id]) || target?.agentName || "";

  useEffect(() => {
    if (!sessionKey) return;
    return transport.subscribe("agent", (raw) => {
      const event = parseAgentEvent(raw);
      if (event) dispatch({ type: "event", event, sessionKey, agentName: nameFor.current(event.agentId), at: Date.now() });
    });
  }, [transport, sessionKey]);

  const dispatchSend = useCallback(
    async (id: string, text: string) => {
      const to = routedTo.current.get(id) ?? agentId;
      if (!to || !sessionKey || inflight.current.has(id)) return;
      inflight.current.add(id);
      dispatch({ type: "delivery", id, delivery: "sending" });
      try {
        await transport.request("chat.send", { agentId: to, sessionKey, message: text, stream: true });
        dispatch({ type: "delivery", id, delivery: "sent" });
      } catch (err) {
        dispatch({ type: "delivery", id, delivery: classifySendFailure(err, transport.state() === "connected") });
      } finally {
        inflight.current.delete(id);
      }
    },
    [transport, agentId, sessionKey],
  );

  const send = useCallback(
    (raw: string, toAgentId?: string) => {
      const text = raw.trim();
      if (!text || !agentId) return;
      const id = newClientId();
      if (toAgentId) routedTo.current.set(id, toAgentId);
      const queued = transport.state() !== "connected";
      dispatch({ type: "send", id, text, at: Date.now(), author: { kind: "me", name: me?.name ?? "" }, queued });
      if (!queued) void dispatchSend(id, text);
    },
    [transport, agentId, me?.name, dispatchSend],
  );

  // Back online: refresh history, then send what never left this device.
  const wasConnected = useRef(connection === "connected");
  useEffect(() => {
    const now = connection === "connected";
    if (now && !wasConnected.current) {
      void history.refetch();
      for (const m of stateRef.current.local) if (m.delivery === "queued") void dispatchSend(m.id, m.text);
    }
    wasConnected.current = now;
  }, [connection, history.refetch, dispatchSend]);

  const retry = useCallback(
    async (id: string) => {
      const m = stateRef.current.local.find((x) => x.id === id);
      if (!m || (m.delivery !== "failed" && m.delivery !== "unknown")) return;
      if (m.delivery === "unknown") {
        // Never replay an uncertain side effect: check whether the server already has it.
        dispatch({ type: "delivery", id, delivery: "sending" });
        const fresh = await history.refetch();
        const landed = fresh.data?.some((h) => h.author.kind === "me" && h.text === m.text && h.at >= m.at - RECONCILE_WINDOW_MS);
        if (landed) return dispatch({ type: "remove", id });
      }
      await dispatchSend(id, m.text);
    },
    [history.refetch, dispatchSend],
  );

  const stop = useCallback(async () => {
    if (!agentId || !sessionKey || !isRunActive(stateRef.current.run)) return;
    setStopError(false);
    dispatch({ type: "stopRequested" });
    try {
      await transport.request("chat.abort", { agentId, sessionKey });
    } catch {
      dispatch({ type: "stopFailed" });
      setStopError(true);
    }
  }, [transport, agentId, sessionKey]);

  /** After a failed run: ask again with the last thing the user said. */
  const retryRun = useCallback(() => {
    const last = [...visibleMessages(stateRef.current)].reverse().find((m: ChatMessage) => m.author.kind === "me");
    dispatch({ type: "dismissRun" });
    if (last) send(last.text);
  }, [send]);

  const messages = useMemo(() => visibleMessages(state), [state]);
  const discard = useCallback((id: string) => dispatch({ type: "remove", id }), []);
  const dismissRun = useCallback(() => dispatch({ type: "dismissRun" }), []);

  return {
    messages,
    run: state.run,
    connection,
    historyStatus: history.status,
    reloadHistory: history.refetch,
    stopError,
    send,
    retry,
    discard,
    stop,
    retryRun,
    dismissRun,
  };
}

export type ChatSession = ReturnType<typeof useChatSession>;
