import { Icon } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { DraftNotSaved } from "../../features/conversation/draft-not-saved";
import { adoptDraft, onDraftsDiscarded, peekDraft, writeDraft } from "../../features/conversation/drafts";
import { sendFailure } from "../../features/conversation/errors";
import { noteFirstRun, startedRun } from "../../features/conversation/followed-run";
import { REFUSED_COPY } from "../../features/conversation/message-item";
import { clientReasonMessages, convMessages } from "../../features/conversation/messages";
import { conversationWith } from "../../features/conversation/new-conversation-link";
import { ListFailure } from "../../features/conversation/room-sidebar";
import { scopeOf, useConversationScope } from "../../features/conversation/scope";
import { startedState } from "../../features/conversation/started-conversation";
import { goBack } from "../../features/conversation/ui-helpers";
import { useAgents } from "../../features/conversation/use-directory";
import { useSignedOutCheck, useVerifiedKey } from "../../features/conversation/verified-key";
import { useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useRetryInPlace } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import {
  adoptFirstMessage,
  forgetFirstMessage,
  onFirstMessageChange,
  patchFirstMessage,
  peekFirstMessage,
  settleFirstMessage,
} from "./first-message";
import { newConversationMessages } from "./messages";

/** The first message's draft key; a composer's names its conversation (`room:…`), never this. */
const DRAFT_PART = "new-conversation";

/**
 * Starts a conversation with an agent. The Gateway makes a conversation with the first turn
 * sent without a key and names it in the turn's start, so the person picks an agent, writes
 * the first message, and lands in the conversation the server made. Demo builds keep their
 * sample rooms (`/rooms/new`).
 *
 * What is written is a draft like a composer's (`drafts.ts`): quitting or signing out warns
 * about it, and it is there again after leaving for another screen, with its agent, a send
 * still out and what went wrong (`first-message.ts`). It goes only when the server confirms
 * the conversation started, on Cancel, or with the account's sign-out.
 */
export default function NewConversationScreen() {
  const t = useT(newConversationMessages);
  const tc = useT(convMessages);
  const tr = useT(clientReasonMessages);
  const { demo, transport } = useRuntime();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const scope = useConversationScope();
  const agentsQ = useAgents();
  const agentsShown = useRetryInPlace(agentsQ);
  const agents = agentsQ.data ?? [];
  const scopedKey = `${scope}|${DRAFT_PART}`;
  const verified = useVerifiedKey(DRAFT_PART);
  const [text, setTextState] = useState(() => peekDraft(verified, scopedKey));
  const signedOut = useSignedOutCheck(verified);
  const setText = (v: string) => {
    if (signedOut()) return;
    setTextState(v);
    writeDraft(verified, scopedKey, v);
    // Written for the agent shown, chosen or preset; one the list lacks stays the choice.
    patchFirstMessage(verified, scopedKey, { agentId: agentId || first.agentId });
  };
  const firstNow = useCallback(() => peekFirstMessage(verified, scopedKey), [verified, scopedKey]);
  const first = useSyncExternalStore(onFirstMessageChange, firstNow, firstNow);
  const { problem } = first;
  const busy = first.sending !== null;
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const ids = { title: useId(), agent: useId(), missing: useId(), message: useId(), hint: useId(), problem: useId() };
  // The first agent listed is the preset, also when the one a draft was written for is no longer
  // listed. An agent this was opened to write to never turns into another one: when the list lacks
  // it (too new for it, or gone), the person picks who gets the message.
  const [openedFor, setOpenedFor] = useState("");
  const chosen = agents.find((a) => a.id === first.agentId);
  const missing = !chosen && openedFor !== "" && first.agentId === openedFor;
  const lookingUp = missing && agentsQ.isFetching;
  const agentId = missing ? "" : ((chosen ?? agents[0])?.id ?? "");
  const close = () => {
    setText("");
    forgetFirstMessage(verified, scopedKey);
    goBack(navigate, "/chat");
  };

  useEffect(() => {
    setTextState(adoptDraft(verified, scopedKey));
    adoptFirstMessage(verified, scopedKey);
  }, [verified, scopedKey]);
  // Opened to write to one agent (from its profile): it is picked, whatever was picked before. Taken
  // once, so a later choice outlives a reload; a message still being sent keeps its own agent.
  const { state } = useLocation();
  const asked = conversationWith(state);
  const { refetch } = agentsQ;
  const listed = useRef(agents);
  listed.current = agents;
  useEffect(() => {
    if (!asked) return;
    if (!firstNow().sending) {
      patchFirstMessage(verified, scopedKey, { agentId: asked });
      setOpenedFor(asked);
    }
    // The agent may be newer than the list read for the conversations.
    if (!listed.current.some((a) => a.id === asked)) void refetch();
    navigate(".", { replace: true, state: null });
  }, [asked, firstNow, verified, scopedKey, navigate, refetch]);
  // Signed out on purpose (in another window, say) while this is open: its text goes too.
  useEffect(
    () =>
      onDraftsDiscarded((keys) => {
        if (verified && keys.includes(verified)) setTextState("");
      }),
    [verified],
  );

  const ready = agents.length > 0;
  useEffect(() => {
    if (ready) messageRef.current?.focus();
  }, [ready]);

  if (demo) return <Navigate replace to="/rooms/new" />;

  const listKey = ["conversation", scope, "sessions.list"];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const message = text.trim();
    if (!message || !agentId || firstNow().sending || signedOut()) return;
    const send = Symbol("first message");
    const mayHaveStarted = firstNow().problem?.kind === "unknown";
    patchFirstMessage(verified, scopedKey, { agentId, problem: null, sending: send });
    try {
      // No key: the server starts a new conversation and answers its key once the run started.
      const sent = await transport.request<{ sessionKey?: unknown }>("chat.send", { agentId, message, stream: true });
      const key = typeof sent?.sessionKey === "string" && sent.sessionKey ? sent.sessionKey : null;
      const stillWanted = settleFirstMessage(send, null);
      const runId = startedRun(sent);
      if (runId && !signedOut()) noteFirstRun(runId, verified);
      // Even a cancelled send can have started a real conversation. Refresh the list
      // but open it only for the send that still owned the draft in this workspace.
      void queryClient.invalidateQueries({ queryKey: listKey });
      if (!stillWanted || scopeOf(useSession.getState()) !== scope) return;
      if (key) navigate(`/chat/${encodeURIComponent(key)}`, { replace: true, state: startedState({ agentId, sessionKey: key }) });
      else navigate("/chat", { replace: true });
    } catch (err) {
      const f = sendFailure(err, transport.state());
      // Held back without a reason to act on, it says nothing of an earlier send that may have started one.
      const held = f.delivery === "failed" && !f.clientReason && !f.refused;
      if (f.delivery === "failed" && !(held && mayHaveStarted))
        settleFirstMessage(send, { kind: "refused", clientReason: f.clientReason, refused: f.refused });
      else {
        // It may have started: the list is read again and the person checks before resending.
        void queryClient.invalidateQueries({ queryKey: listKey });
        settleFirstMessage(send, { kind: "unknown" });
      }
    }
  };

  const refusedReason = () => {
    if (problem?.kind !== "refused") return "";
    if (problem.clientReason) return tr(problem.clientReason);
    // No reason of its own: the client held it back before anything was sent.
    return problem.refused ? tc(REFUSED_COPY[problem.refused]) : t("notSent");
  };

  return (
    <main
      className="main"
      style={{ display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "clamp(12px, 5vh, 48px) 16px" }}
    >
      <form
        className="card float"
        style={{ width: "100%", maxWidth: 640, overflow: "hidden" }}
        onSubmit={submit}
        noValidate
        aria-labelledby={ids.title}
      >
        <div className="row" style={{ padding: "18px 22px", borderBottom: "1px solid var(--rule)" }}>
          <h1 id={ids.title} className="h2 grow" style={{ margin: 0 }}>
            {t("title")}
          </h1>
          <button type="button" className="btn-g" aria-label={t("close")} title={t("close")} onClick={close}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="col" style={{ padding: "20px 22px", gap: 16 }}>
          {agentsQ.status === "pending" && !agentsShown.failed && <div className="small muted">{t("agentsLoading")}</div>}
          {agentsShown.failed && (
            <ListFailure error={agentsShown.error} generic={t("agentsError")} onRetry={agentsShown.retry} busy={agentsShown.busy} />
          )}
          {agentsQ.status === "success" && !ready && <div className="small muted">{t("noAgents")}</div>}
          {ready && (
            <>
              <label className="field" htmlFor={ids.agent}>
                {t("agent")}
                <select
                  id={ids.agent}
                  className="input"
                  value={agentId}
                  disabled={busy}
                  aria-describedby={missing && !lookingUp ? ids.missing : undefined}
                  onChange={(e) => {
                    if (!signedOut()) patchFirstMessage(verified, scopedKey, { agentId: e.target.value });
                  }}
                >
                  {missing && <option value="">{t(lookingUp ? "agentsLoading" : "chooseAgent")}</option>}
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              {missing && !lookingUp && (
                <span id={ids.missing} className="small" role="status">
                  {t("agentMissing")}
                </span>
              )}
              <label className="field" htmlFor={ids.message}>
                {t("message")}
                <textarea
                  id={ids.message}
                  ref={messageRef}
                  className="input"
                  rows={4}
                  value={text}
                  placeholder={t("messagePlaceholder")}
                  readOnly={busy}
                  aria-describedby={problem ? `${ids.hint} ${ids.problem}` : ids.hint}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !isComposingKey(e.nativeEvent)) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
              </label>
              <DraftNotSaved draftKey={verified} text={text} />
              <span id={ids.hint} className="small muted">
                {t("hint")}
              </span>
              {problem && (
                <div id={ids.problem} className="small" role="alert" style={{ color: "var(--danger)" }}>
                  {problem.kind === "refused" ? t("refused", { reason: refusedReason() }) : t("unknown")}{" "}
                  {problem.kind === "unknown" && <Link to="/chat">{t("openList")}</Link>}
                </div>
              )}
            </>
          )}
        </div>
        <div className="row wrap" style={{ padding: "14px 22px", borderTop: "1px solid var(--rule)", justifyContent: "flex-end" }}>
          <button type="button" className="btn-g" onClick={close}>
            {t("cancel")}
          </button>
          <button type="submit" className="btn-p" disabled={!agentId || !text.trim() || busy}>
            {busy ? t("starting") : t("start")}
          </button>
        </div>
      </form>
    </main>
  );
}
