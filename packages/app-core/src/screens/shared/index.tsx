import { formatTime } from "@dewee/core";
import { Avatar, Skeleton, StateNotice, Tag, TrustBadge, Widget } from "@dewee/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { canManageMembers, type Member } from "../../features/sharing/members";
import { sharingMessages } from "../../features/sharing/messages";
import type { SharedMessage, SharedRoomSample } from "../../features/sharing/partners";
import { LocalDemoBadge } from "../../features/sharing/parts";
import { useSharingSamples } from "../../features/sharing/samples";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { sharedMessages } from "./messages";
import { RoomPanel } from "./room-panel";

function MessageText({ text, mention }: { text: string; mention?: string }) {
  if (!mention || !text.includes(mention)) return <p>{text}</p>;
  const [before, ...rest] = text.split(mention);
  return (
    <p>
      {before}
      <span style={{ color: "var(--accent-ink)" }}>{mention}</span>
      {rest.join(mention)}
    </p>
  );
}

function MessageItem({ m }: { m: SharedMessage }) {
  const t = useT(sharedMessages);
  const locale = useLocale();
  return (
    <li className="msg">
      <Avatar name={m.author} kind={m.agent ? "agent" : "person"} hue={m.partner ? "orange" : "green"} />
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="who">
          <b>{m.author}</b> <Tag bronze={m.partner}>{m.agent ? t("agentTag", { org: m.org }) : m.org}</Tag>{" "}
          <time className="muted" dateTime={m.at.toISOString()}>
            {formatTime(m.at, locale)}
          </time>
        </div>
        {m.text && <MessageText text={m.text} mention={m.mention} />}
        {m.status && (
          <div style={{ marginTop: 6 }}>
            <Widget kind={<TrustBadge trust="official">{t("widgetStatus")}</TrustBadge>} title={m.status.title}>
              <div className="pad s13">{m.status.body}</div>
            </Widget>
          </div>
        )}
      </div>
    </li>
  );
}

function SharedRoom({ initial, members }: { initial: SharedRoomSample; members: Member[] }) {
  const t = useT(sharedMessages);
  const userId = useSession((s) => s.user?.id ?? null);
  const actorRole = members.find((m) => m.id === userId && m.status === "active")?.role;
  const [room, setRoom] = useState(initial);
  const [ending, setEnding] = useState(false);
  const [notice, setNotice] = useState("");
  const cancelEnd = useCallback(() => setEnding(false), []);
  const ended = room.status === "ended";
  // Ending removes the End sharing button, so focus moves to the banner that now says
  // sharing ended. Runs after the dialog's own focus restore.
  const banner = useRef<HTMLDivElement>(null);
  const wasEnded = useRef(ended);
  useEffect(() => {
    if (ended && !wasEnded.current) banner.current?.focus();
    wasEnded.current = ended;
  }, [ended]);
  return (
    <main className="main">
      <div className="sh-split">
        <div style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column" }}>
          <div className="row wrap" style={{ padding: "12px 22px", borderBottom: "1px solid var(--rule)" }}>
            <div className="grow">
              <div className="row wrap">
                <h1 className="h2" style={{ fontSize: 22, margin: 0 }}>
                  # {room.name}
                </h1>
                <LocalDemoBadge />
              </div>
              <div className="small muted">{t("ownedBy", { owner: room.ownerOrg, partner: room.partner.name })}</div>
            </div>
            <Link to="/partners/invite" className="btn btn-sm">
              {t("partnerSettings")}
            </Link>
          </div>
          <div
            className={ended ? "card pad row" : "card pad row drum-corner sh-banner"}
            style={{ margin: "14px 22px 0", alignItems: "flex-start" }}
            role="note"
            ref={banner}
            tabIndex={-1}
          >
            <span className="s13 sub">
              {ended ? t("endedBanner", { partner: room.partner.name }) : t("banner", { owner: room.ownerOrg })}
            </span>
          </div>
          <div className="sr" role="status">
            {notice}
          </div>
          <ol className="col" aria-label={t("messages")} style={{ flex: 1, padding: "16px 22px", gap: 16, margin: 0, listStyle: "none" }}>
            {room.messages.map((m) => (
              <MessageItem key={m.id} m={m} />
            ))}
          </ol>
        </div>
        <RoomPanel
          room={room}
          canManage={canManageMembers(actorRole)}
          ending={ending}
          onAskEnd={() => setEnding(true)}
          onCancelEnd={cancelEnd}
          onEnd={() => {
            setRoom((r) => ({ ...r, status: "ended" }));
            setNotice(t("endDone", { partner: room.partner.name }));
            setEnding(false);
          }}
        />
      </div>
    </main>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  const t = useT(sharedMessages);
  return (
    <main className="main" style={{ padding: 28 }}>
      <h1 className="sr">{title}</h1>
      <StateNotice
        title={title}
        body={body}
        action={
          <Link className="btn" to="/chat">
            {t("backToChat")}
          </Link>
        }
      />
    </main>
  );
}

export default function SharedScreen() {
  const t = useT(sharedMessages);
  const common = useT(sharingMessages);
  const { demo } = useRuntime();
  const { roomId } = useParams();
  const { samples, pending, failed } = useSharingSamples();
  if (pending) {
    return (
      <main className="main" style={{ padding: 28 }} aria-busy="true">
        <h1 className="sr">{common("loading")}</h1>
        <Skeleton lines={6} />
      </main>
    );
  }
  if (failed) return <Notice title={common("samplesFailedTitle")} body={common("samplesFailedBody")} />;
  if (!demo || !samples) return <Notice title={t("unavailableTitle")} body={t("unavailableBody")} />;
  const room = samples.demoSharedRoom();
  // An id that is not the sample room never falls back to it.
  if (roomId !== undefined && roomId !== room.id) return <Notice title={t("notFoundTitle")} body={t("notFoundBody")} />;
  return <SharedRoom initial={room} members={samples.demoMembers(Date.now())} />;
}
