import { Avatar, Chip, Icon, Skeleton, Tag } from "@dewee/ui";
import type { ReactNode } from "react";
import { Link, NavLink, useSearchParams } from "react-router";
import { useT } from "../../runtime";
import { panelHref, safeAppId } from "../apps/panel/panel-link";
import { failureKind, failureReason } from "./errors";
import { AuthorAvatar } from "./message-item";
import { convMessages, roomMessages } from "./messages";
import { useConversationSamples } from "./samples";
import type { AgentSummary } from "./types";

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

/** A list failed to load: explain no access or an unreadable reply; offer Retry only when it can help. */
function ListFailure({ error, generic, onRetry }: { error: unknown; generic: string; onRetry(): void }) {
  const t = useT(roomMessages);
  const tc = useT(convMessages);
  const kind = failureKind(error);
  const text =
    kind === "denied"
      ? t("listDenied")
      : kind === "unreadable"
        ? t("listUnreadable")
        : [generic, failureReason(error)].filter(Boolean).join(" ");
  return (
    <div className="small row wrap" role="alert" style={{ padding: "0 10px", gap: 8 }}>
      <span className="grow">{text}</span>
      {kind === "retryable" && (
        <button type="button" className="btn btn-sm" onClick={onRetry}>
          {tc("tryAgain")}
        </button>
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
  agents,
  agentsStatus,
  agentsError,
  onRetryAgents,
  workingAgent,
  alone,
}: {
  title: string;
  entries: ConversationEntry[];
  status: "pending" | "error" | "success";
  error?: unknown;
  onRetry(): void;
  agents: AgentSummary[];
  agentsStatus: "pending" | "error" | "success";
  agentsError?: unknown;
  onRetryAgents(): void;
  /** Name of the agent currently answering in the open conversation. */
  workingAgent?: string;
  /** Compact layout: the list is its own full-width view. */
  alone?: boolean;
}) {
  const t = useT(roomMessages);
  const tc = useT(convMessages);
  const { samples } = useConversationSamples();
  // On its own (narrow windows) the list is a step on the way to a room: a mini-app asked
  // for with `?app=` stays open in the room picked next.
  const [search] = useSearchParams();
  const carriedApp = alone ? safeAppId(search.get("app")) : null;
  const roomHref = (href: string) => {
    const [pathname = "", query = ""] = href.split("?");
    return carriedApp && pathname.startsWith("/chat/") ? panelHref(carriedApp, { pathname, search: query }) : href;
  };
  return (
    <aside className={alone ? "side cv-side cv-alone" : "side cv-side"} aria-label={title}>
      <nav className="col" style={{ gap: 2 }} aria-label={title}>
        <Heading
          action={
            <Link to="/rooms/new" aria-label={t("newRoom")} title={t("newRoom")} className="btn-g" style={{ padding: 2 }}>
              <Icon name="plus" size={14} />
            </Link>
          }
        >
          {title}
        </Heading>
        {status === "pending" && <Skeleton lines={3} />}
        {status === "error" && <ListFailure error={error} generic={t("listError")} onRetry={onRetry} />}
        {status === "success" && entries.length === 0 && (
          <div className="small muted" style={{ padding: "0 10px" }}>
            {t("noSessionsBody")}
          </div>
        )}
        {entries.map((e) => (
          <NavLink key={e.id} to={roomHref(e.href)} className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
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
      </nav>
      {samples && (
        <nav className="col" style={{ gap: 2 }} aria-label={t("direct")}>
          <Heading>{t("direct")}</Heading>
          {samples.DEMO_PEERS.filter((p) => p.kind === "person").map((p) => (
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
      <nav className="col" style={{ gap: 2 }} aria-label={t("agents")}>
        <Heading>{t("agents")}</Heading>
        {agentsStatus === "pending" && <Skeleton lines={2} />}
        {agentsStatus === "error" && <ListFailure error={agentsError} generic={t("agentsError")} onRetry={onRetryAgents} />}
        {agentsStatus === "success" && agents.length === 0 && (
          <div className="small muted" style={{ padding: "0 10px" }}>
            {tc("noAgents")}
          </div>
        )}
        {agents.map((a) => (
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
      {samples && (
        <Link to="/onboarding" className="card pad small sub" style={{ marginTop: "auto", textDecoration: "none", borderStyle: "dashed" }}>
          {t("setup", samples.DEMO_SETUP)} · <span style={{ color: "var(--accent-ink)" }}>{t("setupNext")}</span>
        </Link>
      )}
    </aside>
  );
}
