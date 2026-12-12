import { KNOWLEDGE_SEARCH_QUERY_MAX } from "@dewee/core";
import { Icon, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { useT } from "../../runtime";
import { refetchPressed } from "../../shared/read-retry";
import { DocumentTable } from "./document-list";
import { searchTextOf, searchTooLong } from "./documents";
import { knowledgeMessages } from "./messages";
import { KnowledgeLoadError, StaleNote } from "./read-states";
import { KNOWLEDGE_SEARCH_DEBOUNCE_MS, useKnowledgeSearch, withdraws } from "./use-documents";

/**
 * The Knowledge search box. What the person types goes to the address as `?q=` (trimmed, in
 * place of the current entry) once typing pauses for `KNOWLEDGE_SEARCH_DEBOUNCE_MS`; clearing it
 * returns to the plain list at once. A search covers every document this person may read, so it
 * drops the list filter. The box follows the address when it changes from elsewhere (Back, a
 * filter link).
 */
export function DocumentSearchBox() {
  const t = useT(knowledgeMessages);
  const [params, setParams] = useSearchParams();
  const inAddress = params.get("q") ?? "";
  const [text, setText] = useState(inAddress);

  useEffect(() => {
    setText((current) => (searchTextOf(current) === searchTextOf(inAddress) ? current : inAddress));
  }, [inAddress]);

  useEffect(() => {
    const wanted = searchTextOf(text);
    if (wanted === searchTextOf(inAddress)) return;
    const timer = setTimeout(
      () =>
        setParams(
          (current) => {
            const next = new URLSearchParams(current);
            if (wanted) {
              next.set("q", wanted);
              next.delete("filter");
            } else {
              next.delete("q");
            }
            return next;
          },
          { replace: true },
        ),
      wanted ? KNOWLEDGE_SEARCH_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [text, inAddress, setParams]);

  return (
    <search className="row" style={{ gap: 8, maxWidth: 480 }}>
      <Icon name="search" size={16} />
      <input
        type="search"
        className="input grow"
        aria-label={t("searchLabel")}
        placeholder={t("searchLabel")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && text) {
            e.preventDefault();
            setText("");
          }
        }}
        style={{ minWidth: 0 }}
      />
    </search>
  );
}

/**
 * The documents matching a search (`text` trimmed and not empty). A search longer than the
 * server takes is explained and never sent. A refusal or a switched-off group replaces the
 * results (nothing found before stays visible, even after a later passing failure); a passing
 * failure of a recheck keeps them with a note.
 */
export function SearchResults({ text }: { text: string }) {
  const t = useT(knowledgeMessages);
  if (searchTooLong(text)) {
    return <StateNotice title={t("searchTooLongTitle")} body={t("searchTooLongBody", { max: KNOWLEDGE_SEARCH_QUERY_MAX })} />;
  }
  return <SearchHits text={text} />;
}

function SearchHits({ text }: { text: string }) {
  const t = useT(knowledgeMessages);
  const found = useKnowledgeSearch(text);
  if (found.isPending) return <Skeleton lines={5} />;
  if (found.isError && (withdraws(found.failure) || !found.data)) {
    return <KnowledgeLoadError error={found.error} onRetry={() => void refetchPressed(found)} />;
  }
  const documents = found.data ?? [];
  return (
    <>
      {found.stale && <StaleNote error={found.error} onRetry={() => void refetchPressed(found)} />}
      <div className="sr" role="status" aria-live="polite">
        {t("searchCount", { count: documents.length })}
      </div>
      {documents.length === 0 ? (
        <StateNotice title={t("searchEmptyTitle")} body={t("searchEmptyBody")} />
      ) : (
        <DocumentTable documents={documents} caption={t("searchCaption")} />
      )}
    </>
  );
}
