import { KNOWLEDGE_SEARCH_QUERY_MAX } from "@dewee/core";
import { Icon, Skeleton, StateNotice } from "@dewee/ui";
import { useEffect, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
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
 * drops the list filter. The box follows the address whenever it changes from elsewhere (Back, a
 * filter link), which also cancels a search still waiting for typing to pause: the place the
 * person chose wins over what they had half typed.
 */
export function DocumentSearchBox() {
  const t = useT(knowledgeMessages);
  const [params, setParams] = useSearchParams();
  const inAddress = params.get("q") ?? "";
  // Changes on every navigation, even a link to the address already shown.
  const { key: visit } = useLocation();
  const [text, setText] = useState(inAddress);

  // Keyed on each navigation, not only `q`: a filter link, even one to the filter already shown,
  // must win over a search still waiting for typing to pause. The box's own write leaves `q`
  // equal to what was typed (trimmed), so the text stays as typed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `visit` is the trigger; the value is read through `inAddress`.
  useEffect(() => {
    setText((current) => (searchTextOf(current) === searchTextOf(inAddress) ? current : inAddress));
  }, [visit, inAddress]);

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
          if (e.key === "Escape" && text && !isComposingKey(e.nativeEvent)) {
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
 *
 * One live region stays mounted for as long as a search is shown, through loading, failures and a
 * change of query, and only its text changes, so screen readers announce each new count.
 */
export function SearchResults({ text }: { text: string }) {
  const t = useT(knowledgeMessages);
  const tooLong = searchTooLong(text);
  const found = useKnowledgeSearch(text, !tooLong);
  const failed = found.isError && (withdraws(found.failure) || !found.data);
  const documents = found.data?.documents ?? [];
  // Cut at the limit by the server, judged on its hits before repeats are dropped.
  const capped = found.data?.capped === true;
  const status = tooLong
    ? t("searchTooLongStatus")
    : found.isPending || failed
      ? ""
      : capped
        ? t("searchCountTop", { count: documents.length })
        : t("searchCount", { count: documents.length });
  return (
    <>
      <div className="sr" role="status" aria-live="polite">
        {status}
      </div>
      {tooLong ? (
        <StateNotice title={t("searchTooLongTitle")} body={t("searchTooLongBody", { max: KNOWLEDGE_SEARCH_QUERY_MAX })} />
      ) : found.isPending ? (
        <Skeleton lines={5} />
      ) : failed ? (
        <KnowledgeLoadError error={found.error} onRetry={() => void refetchPressed(found)} />
      ) : (
        <>
          {found.stale && <StaleNote error={found.error} onRetry={() => void refetchPressed(found)} />}
          {capped && <p className="muted">{t("searchCountTop", { count: documents.length })}</p>}
          {documents.length === 0 ? (
            <StateNotice title={t("searchEmptyTitle")} body={t("searchEmptyBody")} />
          ) : (
            <DocumentTable documents={documents} caption={t("searchCaption")} />
          )}
        </>
      )}
    </>
  );
}
