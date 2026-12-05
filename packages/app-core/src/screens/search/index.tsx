import { Avatar, Chip, DemoBadge, formatShortcut, Icon, Kbd, StateNotice } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { AuthorAvatar } from "../../features/conversation/message-item";
import { useConversationSamples } from "../../features/conversation/samples";
import { goBack } from "../../features/conversation/ui-helpers";
import { useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { highlight } from "./match";
import { searchMessages } from "./messages";
import "../../features/conversation/conversation.css";
import { GROUPS, type Scope, type SearchResult, useSearchResults } from "./sources";

const SCOPES: Scope[] = ["all", "messages", "tasks", "files", "people", "apps", "commands"];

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

/** Search & commands (design board 06) as a full page; ⌘K / Ctrl+K stays the quick palette. */
export default function SearchScreen() {
  const t = useT(searchMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "";
  const scope = (SCOPES.includes(params.get("scope") as Scope) ? params.get("scope") : "all") as Scope;
  const results = useSearchResults(query, scope);
  // Messages, tasks and people are searchable only from demo samples until a search method exists.
  const contentSearch = useConversationSamples().status !== "off";
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const ordered = GROUPS.flatMap((g) => results.filter((r) => r.group === g));

  useEffect(() => {
    input.current?.focus();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query or scope starts at the top
  useEffect(() => {
    setActive(0);
  }, [query, scope]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keep the keyboard selection visible
  useEffect(() => {
    document.getElementById(listId)?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const update = (next: { q?: string; scope?: Scope }) =>
    setParams(
      (p) => {
        if (next.q !== undefined) next.q ? p.set("q", next.q) : p.delete("q");
        if (next.scope !== undefined) next.scope === "all" ? p.delete("scope") : p.set("scope", next.scope);
        return p;
      },
      { replace: true },
    );
  const open = (r: SearchResult | undefined, panel = false) => r && navigate(panel && r.panelHref ? r.panelHref : r.href);

  return (
    <main
      className="main cv-search"
      style={{ display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "clamp(12px, 6vh, 60px) 16px" }}
    >
      <div className="card float" style={{ width: "100%", maxWidth: 700, overflow: "hidden" }}>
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
            onChange={(e) => update({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(0, Math.min(ordered.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                open(ordered[active], e.metaKey || e.ctrlKey);
              } else if (e.key === "Escape") {
                e.preventDefault();
                if (query) update({ q: "" });
                else goBack(navigate, "/");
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
          {scope === "files" ? (
            <div style={{ padding: 10 }}>
              <StateNotice title={t("filesOff")} body={t("filesOffBody")} />
            </div>
          ) : !contentSearch && (scope === "messages" || scope === "tasks") ? (
            // No server search method yet: say so instead of implying there are no matches.
            <div style={{ padding: 10 }}>
              <StateNotice title={t("scopeOff")} body={t("scopeOffBody")} />
            </div>
          ) : ordered.length === 0 ? (
            <div style={{ padding: 10 }}>
              <StateNotice
                title={t("noResults", { q: query })}
                body={contentSearch ? t("noResultsBody") : t("liveNoResultsBody")}
                action={
                  scope !== "all" && (
                    <button type="button" className="btn btn-sm" onClick={() => update({ scope: "all" })}>
                      {t("searchAll")}
                    </button>
                  )
                }
              />
            </div>
          ) : (
            <>
              {!query && (
                <div className="small muted" style={{ padding: "6px 10px" }}>
                  {t("emptyHint")}
                </div>
              )}
              {GROUPS.map((g) => {
                const items = ordered.filter((r) => r.group === g);
                if (!items.length) return null;
                return (
                  <section key={g} aria-label={t(g)}>
                    <h2 className="eyebrow" style={{ padding: "10px 10px 6px", margin: 0 }}>
                      {t(g)}
                    </h2>
                    <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                      {items.map((r) => {
                        const i = ordered.indexOf(r);
                        return (
                          <li key={r.id}>
                            <Link
                              to={r.href}
                              className={i === active ? "list-i on" : "list-i"}
                              aria-current={i === active ? "true" : undefined}
                              onMouseEnter={() => setActive(i)}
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
              })}
            </>
          )}
        </div>
        <div className="sr" aria-live="polite">
          {query ? t("results", { n: ordered.length }) : ""}
        </div>
        <div className="row wrap small muted" style={{ padding: "10px 18px", borderTop: "1px solid var(--rule)", gap: 16 }}>
          <span>{contentSearch ? t("onlyYours") : t("liveScopeNote")}</span>
          <span style={{ marginLeft: "auto" }}>
            <Kbd>
              {formatShortcut("Up")}
              {formatShortcut("Down")}
            </Kbd>{" "}
            {t("move")} <Kbd>{formatShortcut("Enter")}</Kbd> {t("open")} <Kbd>{formatShortcut("Mod+Enter")}</Kbd> {t("sidePanel")}
          </span>
        </div>
      </div>
    </main>
  );
}
