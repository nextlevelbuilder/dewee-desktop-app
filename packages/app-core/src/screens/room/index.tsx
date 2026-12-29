import { Avatar, Button, Icon, Skeleton, StateNotice } from "@dewee/ui";
import { useCallback, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { roomMessages } from "../../features/conversation/messages";
import { ListFailure, RoomSidebar } from "../../features/conversation/room-sidebar";
import { useConversationScope } from "../../features/conversation/scope";
import { COMPACT_QUERY, useMediaQuery } from "../../features/conversation/ui-helpers";
import { useAgents, useSessions } from "../../features/conversation/use-directory";
import { RoomComposer } from "../../features/rooms/composer";
import { useRoomDirectory, useRoomTitle } from "../../features/rooms/directory";
import { Members } from "../../features/rooms/members";
import { collab } from "../../features/rooms/messages";
import { Timeline } from "../../features/rooms/timeline";
import { useRoomFeed } from "../../features/rooms/use-room-feed";
import { useAvailability, useConnectionState, useRuntime, useT } from "../../runtime";
import "../../features/rooms/rooms.css";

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
  const t = useT(collab);
  if (demo || !id || !/^[a-zA-Z0-9_-]+$/.test(id))
    return (
      <Link className="btn" to="/chat">
        {t("back")}
      </Link>
    );
  return (
    <div className="cv-room">
      {!compact && chat && <Conversations />}
      <OpenRoom key={JSON.stringify([scope, id])} id={id} direct={!!peerId} compact={compact} />
    </div>
  );
}

function OpenRoom({ id, direct, compact }: { id: string; direct: boolean; compact: boolean }) {
  const directory = useRoomDirectory();
  const { feed, error, paging, offline, request } = useRoomFeed(id);
  const titleOf = useRoomTitle();
  const t = useT(collab);
  const { state } = useLocation();
  const [params] = useSearchParams();
  const [dialog, showDialog] = useState(false);
  const [notice, setNotice] = useState<"partial" | "failed" | null>(state?.partial === true ? "partial" : null);
  const [reply, setReply] = useState("");
  const cancel = useCallback(() => setReply(""), []);
  const online = useConnectionState() === "connected" && !offline;
  const back = (
    <Link className="btn-g" to="/chat" aria-label={t("back")}>
      <Icon name="back" size={18} />
    </Link>
  );
  const invalid = feed && (feed.room.kind === "dm") !== direct;
  if (!feed || !directory.data || invalid) {
    const failed = directory.isError || !!error || invalid;
    return (
      <main className="cv-main pad col">
        <div className="row">{back}</div>
        {failed ? (
          <StateNotice
            title={t("openError")}
            action={
              <ListFailure
                error={directory.error ?? error}
                generic={t("listError")}
                onRetry={() => {
                  if (directory.isError) void directory.refetch();
                  if (error) request("reset");
                }}
                busy={directory.isFetching}
              />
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
  const target = reply || params.get("thread") || undefined;
  const found = feed.messages.find((m) => m.id === target);
  const parent = found?.canReply ? found : undefined;
  // A kept reply may answer a message that is not loaded yet; one that cannot be answered is dropped.
  const replyId = found && !found.canReply ? undefined : target;
  const canPost = send && (!params.has("thread") || !!parent);
  return (
    <main className="cv-main nr-main">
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
        </div>
        {!direct && (
          <Button small onClick={() => showDialog(true)}>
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
        visible={!dialog && online}
        reply={canPost ? (m) => setReply(m.id) : undefined}
      />
      {canPost ? (
        <RoomComposer
          key={`${feed.room.epoch}:${params.get("thread") ?? ""}`}
          feed={feed}
          directory={directory.data}
          name={name}
          offline={!online || !!error}
          replyId={replyId}
          reply={parent}
          restore={setReply}
          thread={params.get("thread") ?? undefined}
          cancel={cancel}
          refresh={request}
        />
      ) : (
        <div className="cv-composer small muted">{t("readOnly")}</div>
      )}
      {dialog && !direct && (
        <Members
          details={feed}
          directory={directory.data}
          compact={compact}
          close={() => showDialog(false)}
          refresh={(failed) => {
            showDialog(false);
            setNotice(failed ? "failed" : null);
            request("reset");
          }}
        />
      )}
    </main>
  );
}
