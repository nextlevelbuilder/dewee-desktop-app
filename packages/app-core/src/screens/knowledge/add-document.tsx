import { KNOWLEDGE_CONTENT_MAX, KNOWLEDGE_TITLE_MAX, type KnowledgeScope, RpcError, relayCodeOf } from "@dewee/core";
import { Dialog, Icon, Segmented, Skeleton } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { peekDraft, writeDraft } from "../../features/conversation/drafts";
import { useConversationScope } from "../../features/conversation/scope";
import { useAgents } from "../../features/conversation/use-directory";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { knowledgeMessages } from "./messages";

type Failure =
  | "addSharedDenied"
  | "addDenied"
  | "addNoAgent"
  | "addUnavailable"
  | "addScope"
  | "addSwitchedOff"
  | "addInvalid"
  | "addLimited"
  | "addUnknown";

/**
 * Why a document was not confirmed as added. Anything that is not the server's clear refusal is
 * unknown: the same text goes again under the same key, which the server answers with the first
 * result.
 */
function failureOf(error: unknown, scope: KnowledgeScope): Failure {
  const code = relayCodeOf(error);
  if (code === "forbidden") return scope === "shared" ? "addSharedDenied" : "addDenied";
  if (code === "scope_required") return "addScope";
  if (code === "not_found") return "addNoAgent";
  if (code === "client_unavailable") return "addUnavailable";
  if (code === "invalid_request") return "addInvalid";
  if (code === "rate_limited" || (error instanceof RpcError && error.code === "RESOURCE_EXHAUSTED")) return "addLimited";
  return "addUnknown";
}

const addedOf = (raw: unknown): { id: string; title: string } => {
  const doc = (raw as { document?: { id?: unknown; title?: unknown } } | null)?.document;
  if (typeof doc?.id !== "string" || typeof doc.title !== "string") throw new Error("unexpected answer");
  return { id: doc.id, title: doc.title };
};

/** The key of one confirmed document: kept while the same text is tried again. */
type Sent = { body: string; key: string };
type Draft = { agent: string; title: string; content: string; scope: KnowledgeScope; sent: Sent | null };

/** The draft only this module wrote; anything unreadable counts as none. */
function draftOf(stored: string): Draft {
  const empty: Draft = { agent: "", title: "", content: "", scope: "personal", sent: null };
  if (!stored) return empty;
  try {
    return { ...empty, ...(JSON.parse(stored) as Partial<Draft>) };
  } catch {
    return empty;
  }
}

/**
 * The Add document button and its dialog. Stays mounted while adding is off, so what was typed is
 * kept and the dialog can say why; `offReason` is that sentence. The draft and its retry key are
 * also held in memory for this account and workspace, should the whole screen be replaced.
 */
export function AddDocument({ offReason }: { offReason?: Failure }) {
  const t = useT(knowledgeMessages);
  const { transport } = useRuntime();
  const browse = useAvailability("knowledge") === "live";
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const agents = useAgents(open);
  const [draftKey] = useState(`${useConversationScope()}|knowledge/add`);
  const [initial] = useState(() => draftOf(peekDraft(null, draftKey)));
  const [agent, setAgent] = useState(initial.agent);
  const [title, setTitle] = useState(initial.title);
  const [content, setContent] = useState(initial.content);
  const [scope, setScope] = useState<KnowledgeScope>(initial.scope);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [added, setAdded] = useState<{ id: string; title: string }>();
  const sent = useRef<Sent | null>(initial.sent);
  const keep = () =>
    writeDraft(null, draftKey, title || content ? JSON.stringify({ agent, title, content, scope, sent: sent.current }) : "");
  useEffect(keep);
  const agentId = agent || (agents.data?.length === 1 ? (agents.data[0]?.id ?? "") : "");
  const ready = !offReason && !!agentId && !!title.trim() && !!content.trim();
  const shown = failure ?? offReason;

  async function add() {
    if (busy || !ready) return;
    const params = { agentId, title: title.trim(), content, scope };
    const body = JSON.stringify(params);
    if (sent.current?.body !== body) sent.current = { body, key: crypto.randomUUID() };
    keep();
    setBusy(true);
    setFailure(undefined);
    try {
      const document = addedOf(await transport.request("knowledge.documents.create", { ...params, idempotencyKey: sent.current.key }));
      sent.current = null;
      writeDraft(null, draftKey, "");
      setAdded(document);
      setTitle("");
      setContent("");
      void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[1]).startsWith("knowledge.") });
    } catch (error) {
      // The host already rechecks capabilities on a refusal. Reading them again here would, on a
      // lost connection, replace the screen and lose the text and its retry key.
      setFailure(failureOf(error, scope));
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    if (busy) return;
    setOpen(false);
    setAdded(undefined);
  };
  return (
    <>
      {!offReason && (
        <button type="button" className="btn-p" onClick={() => setOpen(true)}>
          {t("addDocument")}
        </button>
      )}
      <Dialog open={open} onClose={close} title={t("addDocument")}>
        <div className="col pad" style={{ gap: 14 }}>
          <div className="row">
            <b className="grow">{t("addDocument")}</b>
            <button type="button" className="btn-g" aria-label={t("close")} onClick={close}>
              <Icon name="close" size={16} />
            </button>
          </div>
          {added ? (
            <>
              <p className="s13" role="status" style={{ margin: 0 }}>
                {t("addedTitle", { title: added.title })}
              </p>
              <div className="row wrap">
                <button type="button" className="btn" onClick={() => setAdded(undefined)}>
                  {t("addAnother")}
                </button>
                {browse && (
                  <Link className="btn-p" to={`/knowledge/${encodeURIComponent(added.id)}`} onClick={close}>
                    {t("openAdded")}
                  </Link>
                )}
              </div>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void add();
              }}
            >
              <fieldset className="col" style={{ gap: 14, border: 0, margin: 0, padding: 0 }} disabled={busy}>
                <label className="field">
                  {t("docName")}
                  <input
                    className="input"
                    autoComplete="off"
                    required
                    maxLength={KNOWLEDGE_TITLE_MAX}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label className="field">
                  {t("docText")}
                  <textarea
                    className="input"
                    rows={8}
                    required
                    maxLength={KNOWLEDGE_CONTENT_MAX}
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                  />
                </label>
                {agents.isError ? (
                  <div className="row wrap s13" role="alert">
                    <span className="grow">{t("agentsFailed")}</span>
                    <button type="button" className="btn" onClick={() => void agents.refetch()}>
                      {t("retryAgents")}
                    </button>
                  </div>
                ) : !agents.data ? (
                  <Skeleton lines={1} />
                ) : agents.data.length === 0 ? (
                  <div className="s13 sub">{t("noAgents")}</div>
                ) : (
                  <label className="field">
                    {t("docAgent")}
                    <select className="input" required value={agentId} onChange={(e) => setAgent(e.target.value)}>
                      <option value="" disabled>
                        {t("pickAgent")}
                      </option>
                      {agents.data.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="col">
                  <b className="small">{t("docScope")}</b>
                  <Segmented
                    kind="radio"
                    label={t("docScope")}
                    value={scope}
                    onChange={setScope}
                    options={[
                      { value: "personal", label: t("scopePersonal") },
                      { value: "shared", label: t("scopeShared") },
                    ]}
                  />
                  <div className="small muted">{t(scope === "shared" ? "scopeHintShared" : "scopeHintPersonal")}</div>
                </div>
                {shown && (
                  <div className="small" role="alert">
                    {t(shown)}
                  </div>
                )}
                <div className="row wrap">
                  <button type="button" className="btn" onClick={close}>
                    {t("cancel")}
                  </button>
                  <span className="grow" />
                  <button type="submit" className="btn-p" disabled={!ready}>
                    {t(busy ? "adding" : "addDocument")}
                  </button>
                </div>
              </fieldset>
            </form>
          )}
        </div>
      </Dialog>
    </>
  );
}
