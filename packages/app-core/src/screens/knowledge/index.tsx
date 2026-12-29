import { Icon, Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { useDemoSamples } from "../../features/agents/samples";
import { ActionsOff, LaneDemoBadge, OffButton } from "../../features/agents/ui";
import { useAvailability, useGateReason, useRuntime, useT } from "../../runtime";
import { AddDocument } from "./add-document";
import { AddDocumentDialog, ConnectDriveDialog } from "./dialogs";
import { DocumentDetail } from "./document-detail";
import { DocumentList } from "./document-list";
import { DocumentSearchBox, SearchResults } from "./document-search";
import { DOCUMENT_FILTERS, documentIdOf, parseDocumentFilter, searchTextOf } from "./documents";
import { knowledgeMessages } from "./messages";
import { SourceTable } from "./source-table";
import { filterSources, parseSourceFilter, SOURCE_FILTERS } from "./sources";

/** The page frame both builds share: filters on the side, title and actions, then the body. */
function Frame({ nav, actions, badge, children }: { nav: ReactNode; actions: ReactNode; badge?: ReactNode; children: ReactNode }) {
  const t = useT(knowledgeMessages);
  return (
    <div className="ak-screen">
      <nav className="side ak-side" aria-label={t("filters")}>
        <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
          {t("filters")}
        </div>
        {nav}
      </nav>
      <main className="main ak-page">
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
          <div className="ak-title">
            <div className="row" style={{ gap: 8 }}>
              <div className="eyebrow">{t("eyebrow")}</div>
              {badge}
            </div>
            <h1 className="h1" style={{ marginTop: 6 }}>
              {t("titleA")}
              <span className="em">{t("titleEm")}</span>
              {t("titleB")}
            </h1>
          </div>
          {actions}
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {children}
        <div className="card pad row wrap drum-corner" style={{ background: "var(--paper-2)" }}>
          <span className="grow s13 sub">{t("principle")}</span>
          <span className="sign" style={{ fontSize: 24 }} aria-hidden="true">
            {t("sign")}
          </span>
        </div>
      </main>
    </div>
  );
}

/**
 * Adding a document where the server serves it to this person; otherwise the button stays off with
 * the reason. Connecting Drive as a knowledge source is not served yet.
 */
function Writes() {
  const t = useT(knowledgeMessages);
  const live = useAvailability("knowledge-write") === "live";
  const reason = useGateReason("knowledge-write");
  const off =
    reason === "scope-required"
      ? "addSignInAgain"
      : reason === "forbidden"
        ? "addForbidden"
        : reason === "off"
          ? "addSwitchedOff"
          : "writesOff";
  const refused =
    reason === "scope-required"
      ? "addScope"
      : reason === "forbidden"
        ? "addDenied"
        : reason === "off"
          ? "addSwitchedOff"
          : "addUnavailable";
  return (
    <div className="row wrap">
      <ActionsOff reason={t(live ? "driveOff" : off)}>
        {(describedBy) => (
          <>
            <OffButton describedBy={describedBy}>{t("connectDrive")}</OffButton>
            {!live && (
              <OffButton className="btn-p" describedBy={describedBy}>
                {t("addDocument")}
              </OffButton>
            )}
          </>
        )}
      </ActionsOff>
      <AddDocument offReason={live ? undefined : refused} />
    </div>
  );
}

/**
 * Board 13 on a server that serves Knowledge: the documents this person may read, a search over
 * them (`?q=`, which replaces the list and its filter while it is not empty) and, at
 * `/knowledge/{id}`, one of them. The route is shown only while the server reports Knowledge on
 * for this person (the capability read), and every read re-checks that on the server.
 */
function LiveKnowledge() {
  const t = useT(knowledgeMessages);
  const tl = useT(laneMessages);
  const [params] = useSearchParams();
  const { documentId: raw } = useParams();
  const filter = parseDocumentFilter(params.get("filter"));
  const text = searchTextOf(params.get("q"));
  const documentId = documentIdOf(raw);
  // A search covers every document, so no filter is current while one is shown; a filter link
  // leaves the search.
  const current = (f: string) => f === filter && !text;
  // A member who may add documents but not browse them gets this page with nothing to read.
  const browse = useAvailability("knowledge") === "live";
  const addOnly = useAvailability("knowledge-write") === "live" && !browse;
  const nav = DOCUMENT_FILTERS.map((f) => (
    <Link
      key={f}
      className={current(f) ? "list-i on" : "list-i"}
      to={f === "all" ? "/knowledge" : `/knowledge?filter=${f}`}
      aria-current={current(f) && !raw ? "page" : undefined}
    >
      <Icon name={f === "personal" ? "lock" : "knowledge"} size={16} />
      {t(`filter-${f}`)}
    </Link>
  ));
  if (addOnly)
    return (
      <Frame nav={null} actions={<Writes />}>
        <StateNotice title={t("browseOffTitle")} body={t("browseOffBody")} />
      </Frame>
    );
  return (
    <Frame nav={nav} actions={<Writes />}>
      {raw === undefined ? (
        <>
          <DocumentSearchBox />
          {text ? <SearchResults text={text} /> : <DocumentList filter={filter} />}
        </>
      ) : documentId ? (
        <DocumentDetail key={documentId} documentId={documentId} />
      ) : (
        // Not an id any document has: nothing is asked of the server.
        <StateNotice
          title={tl("notFoundTitle")}
          body={t("docNotFound")}
          action={
            <Link className="btn" to="/knowledge">
              {t("backToList")}
            </Link>
          }
        />
      )}
    </Frame>
  );
}

/** Board 13 in a demo build: the clearly labelled sample sources and the dialogs, with nothing sent. */
function DemoKnowledge() {
  const t = useT(knowledgeMessages);
  const tl = useT(laneMessages);
  const [params] = useSearchParams();
  const filter = parseSourceFilter(params.get("source"));
  const [dialog, setDialog] = useState<"doc" | "drive" | null>(null);
  const { samples, pending } = useDemoSamples();
  const sources = samples ? filterSources(samples.demoKnowledgeSources, filter) : [];
  const nav = SOURCE_FILTERS.map((f) => (
    <Link
      key={f}
      className={f === filter ? "list-i on" : "list-i"}
      to={f === "all" ? "/knowledge" : `/knowledge?source=${f}`}
      aria-current={f === filter ? "page" : undefined}
    >
      <Icon name={f === "private" ? "lock" : "knowledge"} size={16} />
      {t(f)}
    </Link>
  ));
  const actions = (
    <div className="row wrap">
      <button type="button" className="btn" onClick={() => setDialog("drive")}>
        {t("connectDrive")}
      </button>
      <button type="button" className="btn-p" onClick={() => setDialog("doc")}>
        {t("addDocument")}
      </button>
    </div>
  );
  return (
    <>
      <Frame nav={nav} actions={actions} badge={<LaneDemoBadge />}>
        {pending ? (
          <Skeleton lines={5} />
        ) : !samples ? (
          <StateNotice
            title={tl("unavailableTitle")}
            body={t("unavailableBody")}
            action={
              <Link className="btn" to="/">
                {tl("backHome")}
              </Link>
            }
          />
        ) : sources.length === 0 ? (
          <StateNotice
            title={t("emptyTitle")}
            body={t("emptyBody")}
            action={
              <button type="button" className="btn-p" onClick={() => setDialog("doc")}>
                {t("addDocument")}
              </button>
            }
          />
        ) : (
          <SourceTable sources={sources} />
        )}
      </Frame>
      <AddDocumentDialog open={dialog === "doc"} onClose={() => setDialog(null)} />
      <ConnectDriveDialog open={dialog === "drive"} onClose={() => setDialog(null)} />
    </>
  );
}

/**
 * Board 13. A demo build shows labelled sample sources; any other build reads the server's
 * Knowledge Base documents. Adding a document and connecting Drive are not served yet, so they
 * stay switched off with their reason; the demo samples never reach a real build.
 */
export default function KnowledgeScreen() {
  const { demo } = useRuntime();
  return demo ? <DemoKnowledge /> : <LiveKnowledge />;
}
