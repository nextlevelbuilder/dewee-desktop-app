import {
  type FeatureId,
  relayCodeOf,
  SEARCH_SCOPES,
  type SearchHit,
  type SearchScope,
  type SearchSegment,
  searchQuery,
  searchResultTarget,
} from "@dewee/core";
import { Avatar, Chip, DemoBadge, formatShortcut, Icon, type IconName, Kbd, Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router";
import { LoadError } from "../../features/agents/ui";
import { AuthorAvatar } from "../../features/conversation/message-item";
import { useConversationSamples } from "../../features/conversation/samples";
import { goBack } from "../../features/conversation/ui-helpers";
import { useAvailability, useGateReason, useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { shellMessages } from "../../shell/messages";
import { highlight } from "./match";
import { searchMessages } from "./messages";
import "../../features/conversation/conversation.css";
import { useRecentSearches } from "./recent-searches";
import { GROUPS, type Scope, type SearchResult, useSearchResults } from "./sources";
import { type ShownSection, useSearchText, useWorkspaceSearch } from "./use-workspace-search";

const SCOPES: Scope[] = ["all", "messages", "tasks", "knowledge", "files", "people", "apps", "commands"];

/**
 * The server sections each chip asks for. Tasks covers the person's own tasks and team tasks, shown
 * as two sections; Messages waits for the server's message search, and Files, Mini-apps and
 * Commands are this client's own sources.
 */
const SERVER_SCOPES: Partial<Record<Scope, readonly SearchScope[]>> = {
  all: SEARCH_SCOPES,
  tasks: ["tasks", "team_tasks"],
  knowledge: ["knowledge"],
  people: ["agents"],
};

const KIND_ICON: Record<string, IconName> = { knowledge_document: "knowledge", task: "tasks", team_task: "tasks", agent: "agents" };

/**
 * The feature whose sign-in scope each section also needs (knowledge, work, chat). A section the
 * server answers `forbidden` while that feature reads `scope-required` is missing from this sign-in,
 * not from the person's access, so it offers to sign in again instead of saying "no access".
 */
const SECTION_FEATURE: Record<SearchScope, FeatureId> = { knowledge: "knowledge", tasks: "tasks", team_tasks: "tasks", agents: "chat" };

/** Whether a failure is the sign-in missing a scope, which signing in again can fix. */
const needsScope = (error: unknown) => relayCodeOf(error) === "scope_required";

/** Sign in again, then come back to this search. */
function SignInAgain({ primary = false }: { primary?: boolean }) {
  const ts = useT(shellMessages);
  const { pathname, search, hash } = useLocation();
  return (
    <Link className={primary ? "btn-p" : "btn btn-sm"} to="/login" state={{ from: `${pathname}${search}${hash}` }}>
      {ts("signInAgain")}
    </Link>
  );
}

/** One row the keyboard moves across: recent searches, server results and local ones alike. Null `href`: cannot be opened. */
interface Row {
  key: string;
  href: string | null;
  panelHref?: string;
  /** A recent search: choosing it searches for this text again. */
  recent?: string;
  /** A result of the workspace search, which may still answer the text before the last edit. */
  server?: boolean;
  /** A command, not something that was searched for. */
  command?: boolean;
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlight(text, query).map((p, i) =>
        p.hit ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: text segments are positional and immutable
          <mark key={i} className="hl">
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/**
 * The server's own segments, as text only: what it matched is marked, nothing is matched again
 * here. Server text is untrusted: it is a text node, never markup, and bidi-isolated so it cannot
 * reorder the row around it (the mapper also strips its bidi formatting characters).
 */
function Segments({ segments, className }: { segments: SearchSegment[]; className?: string }) {
  return (
    <span dir="auto" className={className} style={{ unicodeBidi: "isolate", overflowWrap: "anywhere" }}>
      {segments.map((s, i) =>
        s.match ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and immutable
          <mark key={i} className="hl">
            {s.text}
          </mark>
        ) : (
          s.text
        ),
      )}
    </span>
  );
}

function Leading({ r }: { r: SearchResult }) {
  if (r.author)
    return r.author.kind === "agent" ? <Avatar name={r.author.name} kind="agent" small /> : <AuthorAvatar author={r.author} small />;
  if (r.app)
    return (
      <span
        className={r.app.iconUrl ? "app-ic img" : "app-ic"}
        aria-hidden="true"
        style={{ width: 24, height: 24, fontSize: 7, color: r.app.color, flex: "none" }}
      >
        {r.app.iconUrl ? <img src={r.app.iconUrl} alt="" /> : r.app.mono}
      </span>
    );
  return <Icon name={r.group === "tasks" ? "tasks" : "chevron"} size={16} />;
}

/** A section's state, as a label with an icon: never colour alone. */
function SectionNote({ icon, text, action }: { icon: IconName; text: string; action?: ReactNode }) {
  return (
    <div className="row wrap small muted" style={{ padding: "4px 10px", gap: 6 }}>
      <Icon name={icon} size={12} />
      <span className="grow">{text}</span>
      {action}
    </div>
  );
}

function SectionRetry({ error, onRetry, busy }: { error: unknown; onRetry: () => void; busy: boolean }) {
  const t = useT(searchMessages);
  const failure = useReadFailure(error);
  if (needsScope(error)) return <SignInAgain />;
  if (error !== undefined && !failure.retryable) return null;
  if (error !== undefined) return <RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} className="btn btn-sm" />;
  return (
    <button type="button" className="btn btn-sm" onClick={onRetry} disabled={busy}>
      {t("tryAgain")}
    </button>
  );
}

function ServerSection({
  section,
  rowIndex,
  active,
  setActive,
  afterMore,
  onOpen,
}: {
  section: ShownSection;
  rowIndex: (key: string) => number;
  active: number;
  setActive: (i: number) => void;
  afterMore: () => void;
  onOpen: () => void;
}) {
  const t = useT(searchMessages);
  const label = t(`section_${section.scope}`);
  const { status } = section;
  // The section's own sign-in scope is missing (the person signed in before it was offered).
  const scopeMissing = useGateReason(SECTION_FEATURE[section.scope]) === "scope-required";
  const count =
    (status === "ok" || status === "partial") && section.total > 0
      ? t(section.totalCapped ? "sectionCountCapped" : "sectionCount", { n: section.total })
      : null;
  const failed = status === "timeout" || status === "error" || status === "partial";
  return (
    <section aria-label={label}>
      <h2 className="eyebrow row" style={{ padding: "10px 10px 6px", margin: 0, gap: 6 }}>
        <span>{label}</span>
        {count && <span className="muted">{count}</span>}
      </h2>
      {status === "forbidden" &&
        (scopeMissing ? (
          <SectionNote icon="lock" text={t("sectionScope")} action={<SignInAgain />} />
        ) : (
          <SectionNote icon="lock" text={t("sectionForbidden")} />
        ))}
      {status === "off" && <SectionNote icon="lock" text={t("sectionOff")} />}
      {status === "ok" && section.hits.length === 0 && section.unreadable === 0 && <SectionNote icon="search" text={t("sectionNone")} />}
      {failed && (
        <SectionNote
          icon="close"
          text={t(status === "partial" ? "sectionPartial" : "sectionFailed")}
          action={<SectionRetry error={section.error} onRetry={section.retry} busy={section.busy} />}
        />
      )}
      {section.unreadable > 0 && <SectionNote icon="close" text={t("sectionUnreadable")} />}
      {/* Always in the page, so what a recheck writes into it is announced. */}
      <div role="status" aria-live="polite">
        {section.removed && <SectionNote icon="close" text={t("sectionRemoved")} />}
      </div>
      {section.hits.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {section.hits.map((hit) => (
            <HitRow
              key={`${hit.kind}:${hit.id}`}
              hit={hit}
              index={rowIndex(rowKey(section.scope, hit))}
              active={active}
              setActive={setActive}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
      {section.loadMore && (
        <div className="row" style={{ padding: "4px 10px", gap: 8 }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={section.busy}
            onClick={() => {
              section.loadMore?.();
              afterMore();
            }}
          >
            {section.busy ? t("loadingMore") : t("showMore")}
          </button>
          {section.error !== undefined && !failed && <span className="small muted">{t("moreFailed")}</span>}
          {section.error !== undefined && !failed && needsScope(section.error) && <SignInAgain />}
        </div>
      )}
    </section>
  );
}

const rowKey = (scope: SearchScope, hit: SearchHit) => `s:${scope}:${hit.kind}:${hit.id}`;

function HitRow({
  hit,
  index,
  active,
  setActive,
  onOpen,
}: {
  hit: SearchHit;
  index: number;
  active: number;
  setActive: (i: number) => void;
  onOpen: () => void;
}) {
  const t = useT(searchMessages);
  const href = searchResultTarget(hit);
  const on = index === active;
  const body = (
    <>
      <Icon name={KIND_ICON[hit.kind] ?? "chevron"} size={16} />
      <span className="grow col" style={{ minWidth: 0, gap: 2 }}>
        <Segments segments={hit.title} />
        {hit.snippet && <Segments segments={hit.snippet} className="small muted" />}
        {!href && <span className="small muted">{t("cantOpen")}</span>}
      </span>
      {on && href && <Kbd>{formatShortcut("Enter")}</Kbd>}
    </>
  );
  return (
    <li>
      {href ? (
        <Link
          to={href}
          className={on ? "list-i on" : "list-i"}
          aria-current={on ? "true" : undefined}
          onMouseEnter={() => setActive(index)}
          onClick={onOpen}
        >
          {body}
        </Link>
      ) : (
        <div className={on ? "list-i on" : "list-i"} aria-current={on ? "true" : undefined} aria-disabled="true">
          {body}
        </div>
      )}
    </li>
  );
}

interface Search {
  q: string;
  scope: Scope;
}

function searchIn(params: URLSearchParams): Search {
  const scope = params.get("scope") as Scope;
  return { q: params.get("q") ?? "", scope: SCOPES.includes(scope) ? scope : "all" };
}

/**
 * The search on screen (the box's text and the chosen chip), kept here and not read back from the
 * address: the router applies an address change a moment after it is asked for, and an input fed
 * from it would put its older text back between two quick keys, losing the letters typed meanwhile.
 *
 * This screen only replaces the address, so a replaced address is its own search coming back, at
 * times older than the one shown by now, and is left alone. Any other navigation (Back, a link to
 * a search) brings the search to show.
 */
function useSearchAddress(): [Search, (next: Partial<Search>) => void] {
  const [params, setParams] = useSearchParams();
  const { key } = useLocation();
  const navigation = useNavigationType();
  const [search, setSearch] = useState(() => searchIn(params));
  const [seen, setSeen] = useState(key);
  if (key !== seen) {
    setSeen(key);
    if (navigation !== "REPLACE") setSearch(searchIn(params));
  }
  // What was last asked for, which the next change builds on even before it is rendered.
  const latest = useRef(search);
  useLayoutEffect(() => {
    latest.current = search;
  }, [search]);
  const update = (change: Partial<Search>) => {
    const next = { ...latest.current, ...change };
    latest.current = next;
    setSearch(next);
    setParams(
      (p) => {
        next.q ? p.set("q", next.q) : p.delete("q");
        next.scope === "all" ? p.delete("scope") : p.set("scope", next.scope);
        return p;
      },
      { replace: true },
    );
  };
  return [search, update];
}

/** Search & commands (design board 06) as a full page; ⌘K / Ctrl+K stays the quick palette. */
export default function SearchScreen() {
  const t = useT(searchMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  const navigate = useNavigate();
  const [{ q: query, scope }, update] = useSearchAddress();
  // The workspace search answers only where the server reports it on; demo builds search samples.
  const availability = useAvailability("search");
  const server = !demo && availability === "live";
  const [composing, setComposing] = useState(false);
  const text = useSearchText(query, composing);
  const found = useWorkspaceSearch(server ? text : null, server ? (SERVER_SCOPES[scope] ?? []) : []);
  const results = useSearchResults(query, scope, server);
  // Messages, tasks and people are searchable only from demo samples in a build without the server's search.
  const contentSearch = useConversationSamples().status !== "off";
  const [active, setActive] = useState(0);
  const { recent, remember, clear } = useRecentSearches();
  const [cleared, setCleared] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const local = GROUPS.flatMap((g) => results.filter((r) => r.group === g));
  const sections = found.enabled ? (found.sections ?? []) : [];
  const typed = query.trim() !== "";
  // The Messages and Files chips explain themselves instead of listing anything.
  const recentShown = typed || scope === "messages" || scope === "files" ? [] : recent;
  const rows: Row[] = [
    ...recentShown.map((r) => ({ key: `r:${r}`, href: null, recent: r })),
    ...sections.flatMap((s) => s.hits.map((h) => ({ key: rowKey(s.scope, h), href: searchResultTarget(h), server: true }))),
    ...local.map((r) => ({ key: r.id, href: r.href, panelHref: r.panelHref, command: r.group === "commands" })),
  ];
  const rowIndex = (key: string) => rows.findIndex((r) => r.key === key);
  // Whether this chip asks the server at all: Files, Messages, Mini-apps and Commands do not.
  const serverScoped = server && (SERVER_SCOPES[scope]?.length ?? 0) > 0;
  const wanted = searchQuery(query);
  const tooShort = serverScoped && typed && wanted === null;
  // Typing has not paused yet (or an input method is composing): the search for what is typed is
  // still to be sent, so nothing reads as "no results" meanwhile.
  const waiting = serverScoped && wanted !== null && text !== wanted;
  const serverPending = (found.enabled && found.isPending) || (waiting && !found.sections);
  const serverFailed = found.enabled && found.isError && !found.sections;
  // A section whose results went away while they were on screen stays, to say so.
  const serverEmpty = sections.every((s) => s.status === "ok" && s.hits.length === 0 && s.unreadable === 0 && !s.removed);

  useEffect(() => {
    input.current?.focus();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query or scope starts at the top
  useEffect(() => {
    setActive(0);
  }, [query, scope]);
  useEffect(() => {
    if (active > 0 && active >= rows.length) setActive(Math.max(0, rows.length - 1));
  }, [active, rows.length]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keep the keyboard selection visible
  useEffect(() => {
    document.getElementById(listId)?.querySelector<HTMLElement>("[aria-current=true]")?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  /** Puts `q` in the search box and the focus with it. */
  const setSearch = (q: string) => {
    update({ q });
    input.current?.focus();
  };
  // A clicked server result answers `text`, the search that was sent, which may be older than what is typed.
  const rememberServer = () => remember(text ?? query);
  // A result that cannot be opened here is never opened: no target is guessed.
  const open = (r: Row | undefined, panel = false) => {
    if (r?.recent !== undefined) return setSearch(r.recent);
    // Pressing Enter means the text as typed, whether or not its results have arrived yet.
    if (!r?.command) remember(query);
    // The results on screen still answer the text before the last edit: Enter does not open one of them.
    if (r?.server && waiting) return;
    const href = panel && r?.panelHref ? r.panelHref : r?.href;
    if (href) navigate(href);
  };

  const sectionCounts = sections
    .filter((s) => s.status === "ok" || s.status === "partial")
    .map((s) =>
      t(s.totalCapped ? "sectionResultsCapped" : "sectionResults", { section: t(`section_${s.scope}`), n: s.total || s.hits.length }),
    );
  const announce = !typed
    ? cleared
      ? t("recentCleared")
      : ""
    : serverPending || waiting
      ? t("searching")
      : [...sectionCounts, t("results", { n: local.length })].join(". ");

  const localGroups = GROUPS.map((g) => {
    const items = local.filter((r) => r.group === g);
    if (!items.length) return null;
    return (
      <section key={g} aria-label={t(g)}>
        <h2 className="eyebrow" style={{ padding: "10px 10px 6px", margin: 0 }}>
          {t(g)}
        </h2>
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {items.map((r) => {
            const i = rowIndex(r.id);
            return (
              <li key={r.id}>
                <Link
                  to={r.href}
                  className={i === active ? "list-i on" : "list-i"}
                  aria-current={i === active ? "true" : undefined}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => g !== "commands" && remember(query)}
                >
                  <Leading r={r} />
                  <span className="grow" style={{ minWidth: 0 }}>
                    <Highlighted text={r.text} query={query} />
                  </span>
                  {r.status && <Chip tone={r.status === "running" ? "accent" : "ok"}>{t(r.status)}</Chip>}
                  {r.trust && <span className={r.trust === "official" ? "trust off" : "trust com"}>{t(r.trust)}</span>}
                  {r.meta && <span className="small muted">{r.meta}</span>}
                  {i === active && <Kbd>{formatShortcut("Enter")}</Kbd>}
                </Link>
              </li>
            );
          })}
        </ul>
      </section>
    );
  });

  let body: ReactNode;
  if (scope === "files") {
    body = (
      <div style={{ padding: 10 }}>
        <StateNotice title={t("filesOff")} body={t("filesOffBody")} />
      </div>
    );
  } else if (scope === "messages" && server) {
    // Message search arrives with the server's next search slice; until then it is not offered.
    body = (
      <div style={{ padding: 10 }}>
        <StateNotice title={t("messagesLater")} body={t("messagesLaterBody")} />
      </div>
    );
  } else if (!server && !contentSearch && (scope === "messages" || scope === "tasks" || scope === "knowledge")) {
    // No server search here: say so instead of implying there are no matches.
    body = (
      <div style={{ padding: 10 }}>
        <StateNotice title={t("scopeOff")} body={t("scopeOffBody")} />
      </div>
    );
  } else if (serverFailed && needsScope(found.error)) {
    // This sign-in does not cover search (it began before search was offered): signing in again does.
    body = (
      <div style={{ padding: 10 }}>
        <StateNotice title={ts("capScopeTitle")} body={ts("capScopeBody")} action={<SignInAgain primary />} />
      </div>
    );
  } else if (serverFailed) {
    body = (
      <div style={{ padding: 10 }}>
        <LoadError error={found.error} onRetry={found.tryAgain} />
      </div>
    );
  } else if (typed && !serverPending && !waiting && !tooShort && serverEmpty && local.length === 0) {
    body = (
      <div style={{ padding: 10 }}>
        <StateNotice
          title={t("noResults", { q: query })}
          body={server || contentSearch ? t("noResultsBody") : t("liveNoResultsBody")}
          action={
            scope !== "all" && (
              <button type="button" className="btn btn-sm" onClick={() => update({ scope: "all" })}>
                {t("searchAll")}
              </button>
            )
          }
        />
      </div>
    );
  } else {
    body = (
      <>
        {!typed && (
          <div className="small muted" style={{ padding: "6px 10px" }}>
            {t("emptyHint")}
          </div>
        )}
        {recentShown.length > 0 && (
          <section aria-label={t("recent")}>
            <div className="row" style={{ padding: "4px 10px", gap: 6 }}>
              <h2 className="eyebrow grow" style={{ margin: 0 }}>
                {t("recent")}
              </h2>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  clear();
                  setCleared(true);
                  setActive(0);
                  input.current?.focus();
                }}
              >
                {t("clearRecent")}
              </button>
            </div>
            <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {recentShown.map((r, i) => (
                <li key={r}>
                  <button
                    type="button"
                    className={i === active ? "list-i on" : "list-i"}
                    aria-current={i === active ? "true" : undefined}
                    style={{ width: "100%", textAlign: "start", border: 0, background: i === active ? undefined : "transparent" }}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => setSearch(r)}
                  >
                    <Icon name="search" size={16} />
                    <span className="grow" dir="auto" style={{ minWidth: 0, unicodeBidi: "isolate", overflowWrap: "anywhere" }}>
                      {r}
                    </span>
                    {i === active && <Kbd>{formatShortcut("Enter")}</Kbd>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {tooShort && (
          <div className="small muted" role="note" style={{ padding: "6px 10px" }}>
            <strong>{t("tooShort")}</strong> {t("tooShortBody")}
          </div>
        )}
        {serverPending && (
          <div style={{ padding: "6px 10px" }}>
            <Skeleton lines={4} />
          </div>
        )}
        {sections.map((s) => (
          <ServerSection
            key={s.scope}
            section={s}
            rowIndex={rowIndex}
            active={active}
            setActive={setActive}
            afterMore={() => input.current?.focus()}
            onOpen={rememberServer}
          />
        ))}
        {localGroups}
      </>
    );
  }

  return (
    <main
      className="main cv-search"
      style={{ display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "clamp(12px, 6vh, 60px) 16px" }}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Escape works from every control in the card, not only the search box */}
      <div
        className="card float"
        onKeyDown={(e) => {
          if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
          e.preventDefault();
          if (query) setSearch("");
          else goBack(navigate, "/");
        }}
        style={{ width: "100%", maxWidth: 700, overflow: "hidden" }}
      >
        <h1 className="sr">{t("title")}</h1>
        <div className="row" style={{ padding: "14px 18px", borderBottom: "1px solid var(--rule)" }}>
          <Icon name="search" size={18} strokeWidth={2} />
          <input
            ref={input}
            type="search"
            className="grow"
            aria-label={t("input")}
            placeholder={t("input")}
            aria-controls={listId}
            value={query}
            onChange={(e) => {
              setCleared(false);
              update({ q: e.target.value });
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (isComposingKey(e.nativeEvent)) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(0, Math.min(rows.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
              } else if (e.key === "Enter") {
                e.preventDefault();
                open(rows[active], e.metaKey || e.ctrlKey);
              }
            }}
            style={{ border: 0, outline: 0, background: "transparent", fontSize: 17, color: "inherit", minWidth: 0 }}
          />
          {demo && <DemoBadge label={ts("demo")} title={ts("demoTitle")} />}
          <Kbd>{formatShortcut("Esc")}</Kbd>
        </div>
        <fieldset
          className="row wrap"
          style={{ padding: "10px 18px", gap: 6, margin: 0, minWidth: 0, border: 0, borderBottom: "1px solid var(--rule)" }}
        >
          <legend className="sr">{t("scopes")}</legend>
          {SCOPES.map((s) => (
            <button
              key={s}
              type="button"
              className={scope === s ? "chip" : "chip chip-n"}
              aria-pressed={scope === s}
              onClick={() => update({ scope: s })}
            >
              {t(s)}
            </button>
          ))}
        </fieldset>
        <div id={listId} className="col" style={{ padding: "10px 8px", gap: 2, maxHeight: "min(60vh, 560px)", overflow: "auto" }}>
          {body}
        </div>
        <div className="sr" role="status" aria-live="polite">
          {announce}
        </div>
        <div className="row wrap small muted" style={{ padding: "10px 18px", borderTop: "1px solid var(--rule)", gap: 16 }}>
          <span>{server || contentSearch ? t("onlyYours") : t("liveScopeNote")}</span>
          <span style={{ marginLeft: "auto" }}>
            <Kbd>
              {formatShortcut("Up")}
              {formatShortcut("Down")}
            </Kbd>{" "}
            {t("move")} <Kbd>{formatShortcut("Enter")}</Kbd> {t("open")}
            {/* Only a mini-app has a side panel here; every other result opens as its own page. */}
            {rows[active]?.panelHref && (
              <>
                {" "}
                <Kbd>{formatShortcut("Mod+Enter")}</Kbd> {t("sidePanel")}
              </>
            )}
          </span>
        </div>
      </div>
    </main>
  );
}
