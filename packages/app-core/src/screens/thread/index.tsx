import { Avatar, DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, Navigate, NavLink, useParams, useSearchParams } from "react-router";
import { ConversationView, useLocalConversation } from "../../features/conversation/conversation-view";
import type { DemoPeer } from "../../features/conversation/demo-store";
import { FindButton } from "../../features/conversation/find-in-conversation";
import { LeaveGuard } from "../../features/conversation/leave-guard";
import { AuthorAvatar } from "../../features/conversation/message-item";
import { convMessages } from "../../features/conversation/messages";
import { useNewConversationLink } from "../../features/conversation/new-conversation-link";
import { useConversationSamples } from "../../features/conversation/samples";
import { SelectButton } from "../../features/conversation/select-messages";
import type { ChatMessage } from "../../features/conversation/types";
import { COMPACT_QUERY, SamplesNotice, useMediaQuery } from "../../features/conversation/ui-helpers";
import { useChatSession } from "../../features/conversation/use-chat-session";
import { NativeRoomForm } from "../../features/rooms/new-room";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { useSession } from "../../shell/session";
import NativeRoom from "../room";
import { threadMessages } from "./messages";
import { ThreadPanel } from "./thread-panel";
import "../../features/conversation/conversation.css";

const NO_PEERS: DemoPeer[] = [];

function PeerAvatar({ peer, small }: { peer: DemoPeer; small?: boolean }) {
  if (peer.kind === "agent") return <Avatar name={peer.name} kind="agent" small={small} />;
  if (peer.kind === "group") return <Avatar name="+" small={small} />;
  return <AuthorAvatar author={{ kind: "person", name: peer.name }} small={small} />;
}

function DirectList({ peers, alone }: { peers: DemoPeer[]; alone?: boolean }) {
  const newLink = useNewConversationLink();
  const t = useT(threadMessages);
  return (
    <aside className={alone ? "side cv-side cv-alone" : "side cv-side"} aria-label={t("direct")}>
      <nav className="col" style={{ gap: 2 }} aria-label={t("direct")}>
        <h2 className="eyebrow" style={{ margin: 0, padding: "0 10px 8px" }}>
          {t("direct")}
        </h2>
        {peers.map((p) => (
          <NavLink key={p.id} to={`/dm/${p.id}`} className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
            <PeerAvatar peer={p} small />
            <span className="grow">{p.name}</span>
            {p.online && <span className="live" aria-hidden="true" />}
          </NavLink>
        ))}
      </nav>
      <Link to={newLink.to} className="btn btn-sm" style={{ margin: "0 10px", alignSelf: "flex-start" }}>
        <Icon name="plus" size={14} />
        {t("newMessage")}
      </Link>
    </aside>
  );
}

function Typing({ name }: { name: string }) {
  const t = useT(threadMessages);
  const [on, setOn] = useState(true);
  useEffect(() => {
    const id = setTimeout(() => setOn(false), 8000);
    return () => clearTimeout(id);
  }, []);
  return (
    <div className="row small muted" style={{ padding: "0 22px 6px", gap: 6, minHeight: 22 }} aria-live="polite">
      {on && (
        <>
          <span className="cv-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {t("typing", { name })}
        </>
      )}
    </div>
  );
}

export default function ThreadScreen() {
  const { demo } = useRuntime();
  const direct = useAvailability("direct-messages");
  const { peerId } = useParams();
  if (!demo && direct === "live") return peerId ? <NativeRoom /> : <NativeRoomForm direct />;
  return <PreviewThread />;
}

function PreviewThread() {
  const t = useT(threadMessages);
  const tc = useT(convMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  const me = useSession((s) => s.user);
  const { peerId } = useParams();
  const [search, setSearch] = useSearchParams();
  const compact = useMediaQuery(COMPACT_QUERY);
  const { samples, status: samplesStatus } = useConversationSamples();
  const peers = samples?.DEMO_PEERS ?? NO_PEERS;
  const peer = peers.find((p) => p.id === peerId);
  const seed = useMemo<ChatMessage[]>(() => samples?.humanDmSeed(peer?.id ?? "") ?? [], [samples, peer?.id]);
  const local = useLocalConversation(seed);
  const agentTarget =
    peer?.kind === "agent" && peer.agentId && peer.sessionKey
      ? { agentId: peer.agentId, sessionKey: peer.sessionKey, agentName: peer.name }
      : null;
  const agentChat = useChatSession(agentTarget);
  // Only the agent conversation sends anything; the sample people threads stay on this device.
  const guard = <LeaveGuard count={agentChat.unkept} onDiscard={agentChat.discardUnkept} />;
  const threadId = search.get("thread");
  const openThread = useCallback((id: string) => setSearch({ thread: id }), [setSearch]);
  const closeThread = useCallback(() => setSearch({}), [setSearch]);

  if (!demo) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <StateNotice
          title={t("unavailableTitle")}
          body={t("unavailableBody")}
          action={
            <Link className="btn" to="/chat">
              {t("openChat")}
            </Link>
          }
        />
      </main>
    );
  }
  if (samplesStatus !== "ready") {
    return (
      <div className="cv-room">
        {guard}
        <SamplesNotice status={samplesStatus === "pending" ? "pending" : "error"} />
      </div>
    );
  }
  if (!peerId) {
    const first = peers[0];
    if (!compact && first) {
      return (
        <>
          {guard}
          <Navigate replace to={`/dm/${first.id}`} />
        </>
      );
    }
    return (
      <div className="cv-room">
        {guard}
        <DirectList peers={peers} alone />
      </div>
    );
  }
  if (!peer) {
    return (
      <div className="cv-room">
        {guard}
        {!compact && <DirectList peers={peers} />}
        <main className="cv-main" style={{ padding: 28 }}>
          <StateNotice
            title={t("notFound")}
            body={t("notFoundBody")}
            action={
              <Link className="btn" to="/dm">
                {t("direct")}
              </Link>
            }
          />
        </main>
      </div>
    );
  }

  const model = agentTarget ? agentChat : local;
  const names = [...peers.map((p) => p.name), me?.name ?? ""];
  const status =
    peer.kind === "agent"
      ? t("agentDm")
      : peer.kind === "group"
        ? t("group", { n: samples?.DEMO_GROUP_SIZE ?? 0 })
        : peer.online
          ? t("activeNow")
          : t("privateTwo");
  const header = (
    <div className="row cv-head">
      {compact && (
        <Link to="/dm" className="btn-g" aria-label={t("direct")} title={t("direct")}>
          <Icon name="back" size={18} />
        </Link>
      )}
      <PeerAvatar peer={peer} />
      <div className="grow" style={{ minWidth: 0 }}>
        <h1 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{peer.name}</h1>
        <div className="small muted">{status}</div>
      </div>
      <FindButton compact />
      <SelectButton compact />
      <DemoBadge label={ts("demo")} title={ts("demoTitle")} />
    </div>
  );

  return (
    <div className={threadId ? "cv-room has-panel" : "cv-room"}>
      {guard}
      {!compact && <DirectList peers={peers} />}
      <ConversationView
        key={peer.id}
        label={peer.name}
        model={model}
        header={header}
        footer={peer.typing ? <Typing name={peer.name} /> : undefined}
        agentName={peer.kind === "agent" ? peer.name : ""}
        names={names}
        onOpenThread={openThread}
        draftKey={`dm:${peer.id}`}
        placeholder={tc("placeholderDm", { name: peer.name })}
        emptyBody={peer.kind === "agent" ? tc("emptyAgent", { agent: peer.name }) : tc("emptyRoomBody")}
        compact={compact}
        minimal={peer.kind !== "agent"}
      />
      {threadId && (
        <ThreadPanel
          key={threadId}
          thread={samples && Object.hasOwn(samples.DEMO_THREADS, threadId) ? samples.DEMO_THREADS[threadId] : undefined}
          names={names}
          onClose={closeThread}
          onAlsoSend={model.send}
        />
      )}
    </div>
  );
}
