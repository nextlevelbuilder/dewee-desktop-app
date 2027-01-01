import { Avatar, ariaKeyShortcut, Chip, formatShortcut, Icon, Skeleton, Tag } from "@dewee/ui";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { Link, NavLink, useSearchParams } from "react-router";
import { useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { GLOBAL_SHORTCUTS } from "../../shell/shortcut-registry";
import { laneMessages } from "../agents/messages";
import { panelHref, safeAppId } from "../apps/panel/panel-link";
import { useRoomIndex } from "../rooms/directory";
import { collab } from "../rooms/messages";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { useReadReason } from "./errors";
import { useListKeys, useSidebarHidden } from "./list-keys";
import { AuthorAvatar } from "./message-item";
import { convMessages, roomMessages } from "./messages";
import { useNewConversationLink } from "./new-conversation-link";
import { useConversationSamples } from "./samples";
import { filterMatches, useSidebarFilter } from "./sidebar-filter";
import { SignInLink } from "./sign-in-link";
import type { AgentSummary } from "./types";

/** Further conversations the list can read on request. */
export interface MoreEntries {
  loading: boolean;
  /** The last read failed; its Try again stays in place. */
  failed: boolean;
  error?: unknown;
  load(): unknown;
}

/**
 * "Show more" under the list, with a failed read explained by the shared read rule. While
 * loading it stays focusable (`aria-disabled`, the press is ignored). Focus that was on it
 * is kept when it changes: on the retry once a read failed, and on the last conversation
 * listed once the list ends (`fallback` when a filter hides them all).
 */
function ShowMore({
  more,
  listRef,
  fallback,
}: {
  more?: MoreEntries;
  listRef: RefObject<HTMLElement | null>;
  fallback: RefObject<HTMLElement | null>;
}) {
  const t = useT(roomMessages);
  const box = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const failed = !!more?.failed;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the control changes shape
  useLayoutEffect(() => {
    if (!focused.current) return;
    const now = document.activeElement;
    if (now && now !== document.body) return;
    const target = more
      ? box.current?.querySelector<HTMLElement>("button, a")
      : ([...(listRef.current?.querySelectorAll<HTMLElement>("a.list-i") ?? [])].at(-1) ?? fallback.current);
    if (!more) focused.current = false;
    target?.focus();
  }, [!!more, failed]);
  const present = !!more;
  // Focus anywhere in it (the button, or a failure's retry) counts; only a move to another
  // element ends it, as a control removed while focused moves focus nowhere.
  useEffect(() => {
    const el = box.current;
    if (!present || !el) return;
    const onIn = () => {
      focused.current = true;
    };
    const onOut = (e: FocusEvent) => {
      if (e.relatedTarget) focused.current = false;
    };
    el.addEventListener("focusin", onIn);
    el.addEventListener("focusout", onOut);
    return () => {
      el.removeEventListener("focusin", onIn);
      el.removeEventListener("focusout", onOut);
    };
  }, [present]);
  if (!more) return null;
  return (
    <div ref={box}>
      {more.failed ? (
        <ListFailure error={more.error} generic={t("moreError")} onRetry={() => void more.load()} busy={more.loading} />
      ) : (
        <button
          type="button"
          className="btn-g btn-sm"
          style={{ alignSelf: "flex-start", margin: "4px 10px" }}
          onClick={() => {
            if (!more.loading) void more.load();
          }}
          aria-disabled={more.loading}
          aria-busy={more.loading}
        >
          {more.loading ? t("loadingMore") : t("showMore")}
        </button>
      )}
    </div>
  );
}

export interface ConversationEntry {
  id: string;
  label: string;
  href: string;
  unread?: number;
  hasTask?: boolean;
  shared?: boolean;
}

function Heading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="row" style={{ padding: "0 10px 6px" }}>
      <h2 className="eyebrow grow" style={{ margin: 0 }}>
        {children}
      </h2>
      {action}
    </div>
  );
}

/**
 * A list failed to load, explained by the shared read rule: sign in again, no access, no
 * membership or an unreadable reply; otherwise the list's own words. Try again only when
 * it can help, after any wait the server asked for, and in place while it runs (`busy`).
 */
export function ListFailure({ error, generic, onRetry, busy }: { error: unknown; generic: string; onRetry(): void; busy: boolean }) {
  const t = useT(roomMessages);
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  const reasonOf = useReadReason();
  const certificate = useCertificateCopy();
  const text =
    failure.kind === "signed-out"
      ? tl("signedOutBody")
      : failure.kind === "denied"
        ? t("listDenied")
        : failure.kind === "not-member"
          ? tl("notMemberBody")
          : failure.kind === "unreadable"
            ? t("listUnreadable")
            : [generic, failure.noAnswer ? certificate.body(t("noAnswer")) : reasonOf(error, failure)].filter(Boolean).join(" ");
  return (
    <div className="small row wrap" role="alert" style={{ padding: "0 10px", gap: 8 }}>
      <span className="grow">{text}</span>
      {failure.kind === "signed-out" ? (
        <SignInLink />
      ) : failure.kind === "not-member" ? (
        <Link className="btn btn-sm" to="/">
          {tl("backHome")}
        </Link>
      ) : (
        failure.retryable && <RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} className="btn btn-sm" />
      )}
    </div>
  );
}

/** Rooms, direct messages and agents for the chat surface (design board 04, left column). */
export function RoomSidebar({
  title,
  entries,
  status,
  error,
  onRetry,
  busy,
  agents,
  agentsStatus,
  agentsError,
  onRetryAgents,
  agentsBusy,
  workingAgent,
  alone,
  more,
}: {
  title: string;
  entries: ConversationEntry[];
  status: "pending" | "error" | "success";
  error?: unknown;
  onRetry(): void;
  /** A person's Try again of the list is in flight; its failure stays shown meanwhile. */
  busy?: boolean;
  agents: AgentSummary[];
  agentsStatus: "pending" | "error" | "success";
  agentsError?: unknown;
  onRetryAgents(): void;
  agentsBusy?: boolean;
  /** Name of the agent currently answering in the open conversation. */
  workingAgent?: string;
  /** Compact layout: the list is its own full-width view. */
  alone?: boolean;
  /** Further conversations exist past those listed. */
  more?: MoreEntries;
}) {
  const t = useT(roomMessages);
  const listRef = useRef<HTMLElement>(null);
  const tc = useT(convMessages);
  const { samples } = useConversationSamples();
  const newLink = useNewConversationLink();
  const index = useRoomIndex();
  const tr = useT(collab);
  const newHref = index.live ? "/chat/new" : newLink.to;
  const newLabel = newLink.room && !index.live ? t("newRoom") : t("newConversation");
  // On its own (narrow windows) the list is a step on the way to a room: a mini-app asked
  // for with `?app=` stays open in the room picked next.
  const [search] = useSearchParams();
  const carriedApp = alone ? safeAppId(search.get("app")) : null;
  const roomHref = (href: string) => {
    const [pathname = "", query = ""] = href.split("?");
    return carriedApp && pathname.startsWith("/chat/") ? panelHref(carriedApp, { pathname, search: query }) : href;
  };
  const aside = useRef<HTMLElement>(null);
  useListKeys(aside);
  // A list that is its own view cannot be put away.
  const hidden = useSidebarHidden((s) => s.hidden) && !alone;
  // Focus is not left on a list that was just put away, nor on the button that brought it back.
  const show = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (hidden && aside.current?.contains(document.activeElement)) show.current?.focus();
  }, [hidden]);
  const people = samples?.DEMO_PEERS.filter((p) => p.kind === "person") ?? [];
  const { query, input, field, onKeyDown } = useSidebarFilter(entries.length + agents.length + people.length + index.entries.length > 0);
  const native = index.entries.filter((e) => !query || filterMatches(e.label, query));
  const listed = query ? entries.filter((e) => filterMatches(e.label, query)) : entries;
  const peopleListed = query ? people.filter((p) => filterMatches(p.name, query)) : people;
  const agentsListed = query ? agents.filter((a) => filterMatches(a.name, query)) : agents;
  // Only what is loaded was looked at: say so while the list goes on, or could not be read whole.
  const partly = !!more || status !== "success";
  const none = query && listed.length === 0 && !native.length ? t(partly ? "filterNoneLoaded" : "filterNone", { q: query }) : "";
  // Said without what was typed, so that typing on does not say it again with every key.
  const noneSaid = none && t(partly ? "filterNoneLoadedSaid" : "filterNoneSaid");
  const found = listed.length + peopleListed.length + agentsListed.length + native.length;
  const said = query ? [noneSaid, found > 0 && t(found === 1 ? "filterOne" : "filterCount", { n: found })].filter(Boolean).join(" ") : "";
  return (
    <>
      {hidden && (
        <button
          ref={show}
          type="button"
          className="btn-g cv-side-show"
          aria-label={t("showList")}
          aria-keyshortcuts={ariaKeyShortcut(GLOBAL_SHORTCUTS.sidebar.keys)}
          title={`${t("showList")} (${formatShortcut(GLOBAL_SHORTCUTS.sidebar.keys)})`}
          onClick={() => {
            flushSync(() => useSidebarHidden.setState({ hidden: false }));
            aside.current?.querySelector<HTMLElement>("input, a[href], button")?.focus();
          }}
        >
          <Icon name="chat" size={18} />
        </button>
      )}
      <aside
        ref={aside}
        className={alone ? "side cv-side cv-alone" : "side cv-side"}
        aria-label={title}
        onKeyDown={onKeyDown}
        hidden={hidden}
      >
        {field}
        <div className="sr" role="status" aria-atomic="true">
          {said}
        </div>
        {(index.live || index.direct) && (
          <nav className="col" aria-label={tr("groups")} style={{ gap: 2 }} data-conversations="">
            <Heading>{tr("groups")}</Heading>
            {index.live && (
              <Link className="btn-g btn-sm row" to="/rooms/new">
                <Icon name="plus" size={14} />
                {t("newRoom")}
              </Link>
            )}
            {index.direct && (
              <Link className="btn-g btn-sm row" to="/dm">
                <Icon name="plus" size={14} />
                {tr("newDirect")}
              </Link>
            )}
            {index.query.isPending && <Skeleton lines={2} />}
            {index.query.isError && (
              <ListFailure
                generic={tr("listError")}
                error={index.query.error}
                onRetry={() => void index.query.refetch()}
                busy={index.query.isFetching}
              />
            )}
            {native.map((e) => (
              <NavLink
                key={e.id}
                to={e.href}
                className={({ isActive }) => (isActive ? "list-i on" : "list-i")}
                data-unread={e.unread ? "" : undefined}
              >
                {e.dm ? <Avatar name={e.label} small /> : <span aria-hidden="true">#</span>}
                <span className="grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {e.label}
                </span>
                {!!e.unread && (
                  <span className="chip chip-n">
                    <span aria-hidden="true">{e.unread}</span>
                    <span className="sr">{t("unread", { n: e.unread })}</span>
                  </span>
                )}
              </NavLink>
            ))}
            {index.query.hasNextPage && (
              <button
                type="button"
                className="btn-g btn-sm"
                disabled={index.query.isFetching}
                onClick={() => void index.query.fetchNextPage()}
              >
                {t("showMore")}
              </button>
            )}
          </nav>
        )}
        <nav ref={listRef} className="col" style={{ gap: 2 }} aria-label={title} data-conversations="">
          <Heading
            action={
              <Link to={newHref} aria-label={newLabel} title={newLabel} className="btn-g" style={{ padding: 2 }}>
                <Icon name="plus" size={14} />
              </Link>
            }
          >
            {title}
          </Heading>
          {status === "pending" && <Skeleton lines={3} />}
          {status === "error" && <ListFailure error={error} generic={t("listError")} onRetry={onRetry} busy={!!busy} />}
          {status === "success" && entries.length === 0 && (
            <div className="small muted" style={{ padding: "0 10px" }}>
              {t("noSessionsBody")}
            </div>
          )}
          {none && entries.length > 0 && (
            <div className="small muted" style={{ padding: "0 10px", overflowWrap: "anywhere" }}>
              {none}
            </div>
          )}
          {listed.map((e) => (
            <NavLink
              key={e.id}
              to={roomHref(e.href)}
              className={({ isActive }) => (isActive ? "list-i on" : "list-i")}
              data-unread={e.unread ? "" : undefined}
            >
              <span className="grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {e.label}
              </span>
              {e.hasTask && <Chip>{t("taskRunning")}</Chip>}
              {!!e.unread && (
                <span className="chip chip-n">
                  <span aria-hidden="true">{e.unread}</span>
                  <span className="sr">{t("unread", { n: e.unread })}</span>
                </span>
              )}
              {e.shared && <Tag bronze>{t("shared")}</Tag>}
            </NavLink>
          ))}
          {status === "success" && <ShowMore more={more} listRef={listRef} fallback={input} />}
        </nav>
        {samples && (!query || peopleListed.length > 0) && (
          <nav className="col" style={{ gap: 2 }} aria-label={t("direct")}>
            <Heading>{t("direct")}</Heading>
            {peopleListed.map((p) => (
              <Link key={p.id} className="list-i" to={`/dm/${p.id}`}>
                <AuthorAvatar author={{ kind: "person", name: p.name }} small />
                <span className="grow">{p.name}</span>
                {p.online && (
                  <>
                    <span className="live" aria-hidden="true" />
                    <span className="sr">{t("online")}</span>
                  </>
                )}
              </Link>
            ))}
          </nav>
        )}
        {(!query || agentsListed.length > 0 || agentsStatus !== "success") && (
          <nav className="col" style={{ gap: 2 }} aria-label={t("agents")}>
            <Heading>{t("agents")}</Heading>
            {agentsStatus === "pending" && <Skeleton lines={2} />}
            {agentsStatus === "error" && (
              <ListFailure error={agentsError} generic={t("agentsError")} onRetry={onRetryAgents} busy={!!agentsBusy} />
            )}
            {agentsStatus === "success" && agents.length === 0 && (
              <div className="small muted" style={{ padding: "0 10px" }}>
                {tc("noAgents")}
              </div>
            )}
            {agentsListed.map((a) => (
              <Link key={a.id} className="list-i" to={`/agents/${encodeURIComponent(a.id)}`}>
                <Avatar name={a.name} kind="agent" small />
                <span className="grow">{a.name}</span>
                {workingAgent === a.name && (
                  <span className="small" style={{ color: "var(--accent-ink)" }}>
                    {t("working")}
                  </span>
                )}
              </Link>
            ))}
          </nav>
        )}
        {samples && (
          <Link
            to="/onboarding"
            className="card pad small sub"
            style={{ marginTop: "auto", textDecoration: "none", borderStyle: "dashed" }}
          >
            {t("setup", samples.DEMO_SETUP)} · <span style={{ color: "var(--accent-ink)" }}>{t("setupNext")}</span>
          </Link>
        )}
      </aside>
    </>
  );
}
