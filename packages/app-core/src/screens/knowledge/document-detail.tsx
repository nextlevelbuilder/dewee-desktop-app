import { formatRelativeTime } from "@dewee/core";
import { Icon, Skeleton } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { ActionsOff, NotReported, OffButton } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { useDocumentTitle } from "../../shared/use-document-title";
import { documentTime, type KnowledgeDocument } from "./documents";
import { knowledgeMessages } from "./messages";
import { KnowledgeLoadError, StaleNote } from "./read-states";
import { useKnowledgeDocument, withdraws } from "./use-documents";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row s13" style={{ gap: 12 }}>
      <dt className="sub" style={{ minWidth: 140 }}>
        {label}
      </dt>
      <dd style={{ margin: 0 }}>{children}</dd>
    </div>
  );
}

function Fields({ doc }: { doc: KnowledgeDocument }) {
  const t = useT(knowledgeMessages);
  const locale = useLocale();
  const now = new Date();
  const time = (value: string | undefined) => {
    const d = documentTime(value);
    return d ? formatRelativeTime(d, now, locale) : <NotReported />;
  };
  return (
    <dl className="col" style={{ gap: 8, margin: 0 }}>
      <Field label={t("fieldSource")}>{doc.path ? <span className="mono">{doc.path}</span> : <NotReported />}</Field>
      <Field label={t("fieldType")}>{doc.docType ?? <NotReported />}</Field>
      <Field label={t("fieldFor")}>{t(`scope-${doc.scope}`)}</Field>
      {/* The server names neither the agents that read a document nor its owner. */}
      <Field label={t("fieldAgents")}>
        <NotReported />
      </Field>
      <Field label={t("fieldOwner")}>
        <NotReported />
      </Field>
      <Field label={t("fieldAdded")}>{time(doc.createdAt)}</Field>
      <Field label={t("fieldUpdated")}>{time(doc.updatedAt)}</Field>
    </dl>
  );
}

/** The text as plain text, never as markup: a document's content is data, not page content. */
function Content({ content }: { content: string | undefined }) {
  const t = useT(knowledgeMessages);
  if (content === undefined) return <span className="small muted">{t("contentMissing")}</span>;
  if (content.trim() === "") return <span className="small muted">{t("contentEmpty")}</span>;
  return (
    <>
      <pre className="s13" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0, fontFamily: "inherit" }}>
        {content}
      </pre>
      <span className="small muted row" style={{ gap: 6 }}>
        <Icon name="lock" size={12} />
        {t("masked")}
      </span>
    </>
  );
}

/**
 * Board 13: one document. Only what the server sends is shown, and only while it still lets this
 * person read the document: a refusal or a `not_found` on any read replaces the whole detail.
 */
export function DocumentDetail({ documentId }: { documentId: string }) {
  const t = useT(knowledgeMessages);
  const { search } = useLocation();
  const doc = useKnowledgeDocument(documentId);
  // A withdrawing failure hides the text at once; the read then drops it, so it stays hidden
  // through any later passing failure until the document is read again.
  const withdrawn = doc.isError && (withdraws(doc.failure) || !doc.data);
  useDocumentTitle(doc.data && !withdrawn ? (doc.data.title ?? t("untitled")) : undefined);
  const back = (
    <Link className="btn-g row" style={{ gap: 6, alignSelf: "flex-start" }} to={`/knowledge${search}`}>
      <Icon name="back" size={14} />
      {t("backToList")}
    </Link>
  );
  if (doc.isPending)
    return (
      <>
        {back}
        <Skeleton lines={6} />
      </>
    );
  if (withdrawn || !doc.data)
    return (
      <>
        {back}
        <KnowledgeLoadError error={doc.error} onRetry={() => void refetchPressed(doc)} notFoundBody={t("docNotFound")} />
      </>
    );
  const d = doc.data;
  return (
    <>
      {back}
      {doc.isRefetchError && <StaleNote error={doc.error} onRetry={() => void refetchPressed(doc)} />}
      <article className="col" style={{ gap: 16 }} aria-labelledby="ak-doc-title">
        <h2 id="ak-doc-title" className="h2" style={{ margin: 0 }}>
          {d.title ?? t("untitled")}
        </h2>
        <section className="card pad col" aria-label={t("detailsLabel")}>
          <Fields doc={d} />
          <ActionsOff reason={t("manageOff")}>
            {(describedBy) => (
              <>
                <OffButton describedBy={describedBy}>{t("share")}</OffButton>
                <OffButton describedBy={describedBy}>{t("remove")}</OffButton>
              </>
            )}
          </ActionsOff>
        </section>
        {d.summary && (
          <section className="card pad col" aria-labelledby="ak-doc-summary">
            <b id="ak-doc-summary">{t("summary")}</b>
            <span className="s13">{d.summary}</span>
          </section>
        )}
        <section className="card pad col" aria-labelledby="ak-doc-content">
          <b id="ak-doc-content">{t("content")}</b>
          <Content content={d.content} />
        </section>
      </article>
    </>
  );
}
