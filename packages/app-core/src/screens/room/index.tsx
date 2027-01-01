import { Avatar, Button, Icon, Skeleton, StateNotice } from "@dewee/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { FindButton, FindProvider } from "../../features/conversation/find-in-conversation";
import { Inspector, useInspectorExpanded, useInspectorShortcut } from "../../features/conversation/inspector";
import { roomMessages } from "../../features/conversation/messages";
import { ListFailure, RoomSidebar } from "../../features/conversation/room-sidebar";
import { useConversationScope } from "../../features/conversation/scope";
import { SelectButton, SelectProvider } from "../../features/conversation/select-messages";
import { COMPACT_QUERY, useMediaQuery } from "../../features/conversation/ui-helpers";
import { useAgents, useSessions } from "../../features/conversation/use-directory";
import { RoomComposer } from "../../features/rooms/composer";
import { useRoomDirectory, useRoomTitle } from "../../features/rooms/directory";
import { Members } from "../../features/rooms/members";
import { collab } from "../../features/rooms/messages";
import { quoteOf } from "../../features/rooms/quote";
import { ThreadDrawer } from "../../features/rooms/thread-drawer";
import { Timeline } from "../../features/rooms/timeline";
import { useRoomFeed } from "../../features/rooms/use-room-feed";
import { useCertificateCopy } from "../../features/start/use-certificate-warning";
import { useAvailability, useConnectionState, useRuntime, useT } from "../../runtime";
import { focusedControl } from "../../shared/focused-control";
import "../../features/rooms/rooms.css";

/** At these widths the side panel lies over the room. */
const OVERLAY_QUERY = "(max-width: 1024px)";

function Conversations() {
  const t = useT(roomMessages);
  const agents = useAgents();
  const sessions = useSessions();
  return (
    <RoomSidebar
      title={t("conversations")}
      agents={agents.data ?? []}
      agentsStatus={agents.status}
      agentsError={agents.error}
      onRetryAgents={() => void agents.refetch()}
      agentsBusy={agents.isFetching}
      entries={(sessions.data ?? []).map((s) => ({ id: s.key, label: s.title, href: `/chat/${encodeURIComponent(s.key)}` }))}
      status={sessions.status}
      error={sessions.error}
      busy={sessions.isFetching}
      onRetry={() => void sessions.refetch()}
      more={sessions.more}
    />
  );
}

export default function NativeRoom() {
  const { roomId, peerId } = useParams();
  const { demo } = useRuntime();
  const scope = useConversationScope();
  const compact = useMediaQuery(COMPACT_QUERY);
  const chat = useAvailability("chat") === "live";
  const id = roomId ?? peerId;
  const [params] = useSearchParams();
  const t = useT(collab);
  if (demo || !id || !/^[a-zA-Z0-9_-]+$/.test(id))
    return (
      <Link className="btn" to="/chat">
        {t("back")}
      </Link>
    );
  return (
    <div className={params.has("thread") || (!!roomId && params.get("panel") === "members") ? "cv-room has-panel" : "cv-room"}>
      {!compact && chat && <Conversations />}
      <OpenRoom key={JSON.stringify([scope, id])} id={id} direct={!!peerId} compact={compact} />
    </div>
  );
}

function OpenRoom({ id, direct, compact }: { id: string; direct: boolean; compact: boolean }) {
  const directory = useRoomDirectory();
  const { feed, error, paging, offline, canReopen, request } = useRoomFeed(id);
  const titleOf = useRoomTitle();
  const t = useT(collab);
  const certificate = useCertificateCopy();
  const { state, key } = useLocation();
  const lastVisit = useRef(key);
  const [params, setParams] = useSearchParams();
  const thread = params.get("thread") ?? undefined;
  const [notice, setNotice] = useState<"partial" | "failed" | null>(state?.partial === true ? "partial" : null);
  const [reply, setReply] = useState("");
  const cancel = useCallback(() => setReply(""), []);
  const [quoted, setQuoted] = useState("");
  const onQuoted = useCallback(() => setQuoted(""), []);
  const [locked, setLocked] = useState(false);
  // Choosing the current room changes the navigation key without remounting this screen.
  // Keep healthy readers and their drafts intact across panel and thread navigation.
  useEffect(() => {
    const revisited = lastVisit.current !== key;
    lastVisit.current = key;
    if (!canReopen) return;
    setReply("");
    setQuoted("");
    setLocked(false);
    if (revisited) request("reset");
  }, [canReopen, key, request]);
  /** The side panel's view: the room's people, else the open thread. */
  const mode = !direct && params.get("panel") === "members" ? "members" : thread ? "thread" : undefined;
  /** The control that opened the panel, to give focus back to it. */
  const opener = useRef<HTMLElement | null>(null);
  const shown = useRef({ mode, thread });
  const lastThread = useRef(thread);
  if (thread) lastThread.current = thread;
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    const was = shown.current;
    shown.current = { mode, thread };
    if (mode || !was.mode) return;
    // A thread opened by its address has no opener: go to the message it started from.
    const row = [...(main.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((li) => li.dataset.row === was.thread);
    (opener.current?.isConnected ? opener.current : row)?.focus({ preventScroll: true });
    opener.current = null;
  }, [mode, thread]);
  const openThread = useCallback(
    (id: string, from: HTMLElement) => {
      opener.current = from;
      setParams({ thread: id });
    },
    [setParams],
  );
  const openMembers = () => {
    opener.current = focusedControl();
    setParams((p) => {
      p.set("panel", "members");
      return p;
    });
  };
  const closePanel = useCallback(() => setParams({}), [setParams]);
  // Views of one panel: switching them adds no step to the history.
  const showView = (view: "thread" | "members") =>
    setParams(
      (p) => {
        if (view === "members") p.set("panel", "members");
        else p.delete("panel");
        return p;
      },
      { replace: true },
    );
  useInspectorShortcut(() => {
    if (!feed) return;
    if (mode) closePanel();
    else if (lastThread.current) openThread(lastThread.current, focusedControl() ?? document.body);
    else if (!direct) openMembers();
  });
  const connected = useConnectionState() === "connected";
  const online = connected && !offline;
  const overlaid = useMediaQuery(OVERLAY_QUERY);
  const expanded = useInspectorExpanded((s) => s.expanded);
  const back = (
    <Link className="btn-g" to="/chat" aria-label={t("back")}>
      <Icon name="back" size={18} />
    </Link>
  );
  const invalid = feed && (feed.room.kind === "dm") !== direct;
  if (!feed || !directory.data || invalid) {
    const failed = directory.isError || !!error || invalid;
    const offerReopen = canReopen && !directory.isError;
    return (
      <main className="cv-main pad col">
        <div className="row">{back}</div>
        {failed ? (
          <StateNotice
            title={offerReopen ? t("reopenError") : certificate.title(t("openError"))}
            action={
              offerReopen ? (
                <Button small onClick={() => request("reset")} disabled={!connected}>
                  {t("again")}
                </Button>
              ) : (
                <ListFailure
                  error={directory.error ?? error}
                  generic={t("listError")}
                  onRetry={() => {
                    if (directory.isError) void directory.refetch();
                    if (error) request("reset");
                  }}
                  busy={directory.isFetching}
                />
              )
            }
          />
        ) : !online ? (
          <div role="status">{t("offline")}</div>
        ) : (
          <Skeleton lines={5} />
        )}
      </main>
    );
  }
  const name = titleOf(feed.room, directory.data);
  const send = feed.room.active && ["owner", "admin", "member"].includes(feed.room.role);
  const found = feed.messages.find((m) => m.id === reply);
  const parent = found?.canReply ? found : undefined;
  // A kept reply may answer a message that is not loaded yet; one that cannot be answered is dropped.
  const replyId = found && !found.canReply ? undefined : reply || undefined;
  // Under a panel that covers it, the room is neither usable nor being read.
  const covered = (overlaid || expanded) && !!mode;
  return (
    <>
      <FindProvider available={feed.messages.length > 0}>
        <SelectProvider conversation={`native/${id}`} available={feed.messages.length > 0}>
          <main ref={main} className="cv-main nr-main" inert={covered}>
            <header className="row cv-head">
              {compact && back}
              <Avatar name={name} />
              <div className="grow">
                <h1 className="nr-truncate" title={name}>
                  {name}
                </h1>
                <div className="small muted">
                  {direct ? t("direct") : t("memberCount", { people: feed.members.length, agents: feed.agents.length })}
                </div>
                {!direct && feed.room.topic && (
                  <div className="small muted nr-truncate" title={feed.room.topic}>
                    {feed.room.topic}
                  </div>
                )}
              </div>
              <FindButton compact={compact} />
              <SelectButton compact={compact} />
              {!direct && (
                <Button small aria-expanded={mode === "members"} onClick={mode === "members" ? closePanel : openMembers}>
                  {t("members")}
                </Button>
              )}
            </header>
            {notice && (
              <div className="cv-list-notice row small" role="alert">
                {t(notice)}
                <Button variant="ghost" small aria-label={t("close")} onClick={() => setNotice(null)}>
                  <Icon name="close" size={14} />
                </Button>
              </div>
            )}
            {(!online || error != null) && (
              <div className="cv-list-notice small" role="status">
                {t(!online ? "offline" : "stale")}
              </div>
            )}
            <Timeline
              feed={feed}
              directory={directory.data}
              label={name}
              paging={paging}
              request={request}
              failed={error != null}
              openThread={openThread}
              locked={locked}
              target={params.get("message") ?? undefined}
              visible={online && !covered}
              reply={send ? (m) => setReply(m.id) : undefined}
              quote={
                send
                  ? (m, words) => {
                      // Quoting must not call an agent, which answering its message would.
                      if (m.kind !== "agent") setReply(m.id);
                      setQuoted(quoteOf(words));
                    }
                  : undefined
              }
            />
            {send ? (
              <RoomComposer
                key={feed.room.epoch}
                feed={feed}
                directory={directory.data}
                name={name}
                offline={!online || !!error}
                replyId={replyId}
                reply={parent}
                focus={parent?.id}
                restore={setReply}
                onLocked={setLocked}
                quoted={quoted}
                onQuoted={onQuoted}
                cancel={cancel}
                refresh={request}
              />
            ) : (
              <div className="cv-composer small muted">{t("readOnly")}</div>
            )}
          </main>
        </SelectProvider>
      </FindProvider>
      {mode && (
        <Inspector
          title={mode === "members" ? t("members") : t("thread")}
          closeLabel={mode === "members" ? t("close") : t("closeThread")}
          onClose={closePanel}
          tabs={
            thread && !direct
              ? {
                  value: mode,
                  onChange: showView,
                  items: [
                    { id: "thread", label: t("thread") },
                    { id: "members", label: t("members") },
                  ],
                }
              : undefined
          }
        >
          {mode === "members" ? (
            <Members
              details={feed}
              directory={directory.data}
              close={closePanel}
              reload={() => request("sync")}
              refresh={(failed) => {
                // The open thread stays; a failure is told in the room, so nothing may cover it.
                if (thread && !failed) showView("thread");
                else closePanel();
                setNotice(failed ? "failed" : null);
                request("reset");
              }}
            />
          ) : (
            <ThreadDrawer
              key={thread}
              root={thread!}
              feed={feed}
              directory={directory.data}
              name={name}
              paging={paging}
              request={request}
              failed={error != null}
              online={online}
              send={send}
              visible={online}
              close={closePanel}
            />
          )}
        </Inspector>
      )}
    </>
  );
}
