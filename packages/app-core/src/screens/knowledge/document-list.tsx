import { formatRelativeTime } from "@dewee/core";
import { Skeleton, StateNotice } from "@dewee/ui";
import { Link, useLocation } from "react-router";
import { NotReported } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import { type DocumentFilter, documentTime, type KnowledgeDocument } from "./documents";
import { knowledgeMessages } from "./messages";
import { KnowledgeLoadError, StaleNote } from "./read-states";
import { useKnowledgeDocuments, withdraws } from "./use-documents";

function DocumentTable({ documents }: { documents: KnowledgeDocument[] }) {
  const t = useT(knowledgeMessages);
  const locale = useLocale();
  const { search } = useLocation();
  const now = new Date();
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 520 }}>
        <caption className="sr">{t("docsCaption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("colDocument")}</th>
            <th scope="col">{t("colFor")}</th>
            <th scope="col">{t("colUpdated")}</th>
          </tr>
        </thead>
        <tbody>
          {documents.map((d) => {
            const updated = documentTime(d.updatedAt);
            return (
              <tr key={d.id}>
                <td>
                  {/* The filter stays in the link, so Back returns to the same list. */}
                  <Link to={`/knowledge/${d.id}${search}`}>
                    <b>{d.title ?? t("untitled")}</b>
                  </Link>
                  {d.summary && <div className="small muted">{d.summary}</div>}
                </td>
                <td>{t(`scope-${d.scope}`)}</td>
                <td className="muted">{updated ? formatRelativeTime(updated, now, locale) : <NotReported />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The documents this person may read, one filter at a time, a page at a time. A refusal or a
 * switched-off group replaces the list (nothing read before stays visible); a passing failure
 * keeps the list with a note.
 */
export function DocumentList({ filter }: { filter: DocumentFilter }) {
  const t = useT(knowledgeMessages);
  const docs = useKnowledgeDocuments(filter);
  const failure = useReadFailure(docs.error);
  if (docs.isPending) return <Skeleton lines={5} />;
  // A refusal, even on "Show more", withdraws every page read before it.
  if (docs.isError && (withdraws(failure) || !docs.data)) {
    return <KnowledgeLoadError error={docs.error} onRetry={() => void refetchPressed(docs)} />;
  }
  const documents = docs.data?.pages.flatMap((p) => p.documents) ?? [];
  return (
    <>
      {docs.isRefetchError && <StaleNote error={docs.error} onRetry={() => void refetchPressed(docs)} />}
      {documents.length === 0 ? (
        <StateNotice title={t("docsEmptyTitle")} body={filter === "all" ? t("docsEmptyBody") : t("docsEmptyFiltered")} />
      ) : (
        <DocumentTable documents={documents} />
      )}
      {/* A passing failure of "Show more" keeps the pages already read. */}
      {docs.isFetchNextPageError ? (
        <div className="row wrap small muted" role="status">
          <span className="grow">{t("moreFailed")}</span>
          {failure.retryable && (
            <RetryAction failure={failure} error={docs.error} onRetry={() => void docs.fetchNextPage()} className="btn btn-sm" />
          )}
        </div>
      ) : (
        docs.hasNextPage && (
          <div className="row">
            <button
              type="button"
              className="btn"
              aria-disabled={docs.isFetchingNextPage || undefined}
              onClick={() => {
                if (!docs.isFetchingNextPage) void docs.fetchNextPage();
              }}
            >
              {t("showMore")}
            </button>
          </div>
        )
      )}
    </>
  );
}
