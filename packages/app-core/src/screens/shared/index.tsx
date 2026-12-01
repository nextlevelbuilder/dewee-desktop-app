import { formatTime } from "@dewee/core";
import { Avatar, StateNotice, Tag, TrustBadge, Widget } from "@dewee/ui";
import { useCallback, useState } from "react";
import { Link } from "react-router";
import { demoSharedRoom, type SharedMessage, type SharedRoomSample } from "../../features/sharing/demo";
import { LocalDemoBadge } from "../../features/sharing/parts";
import { useLocale, useRuntime, useT } from "../../runtime";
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

function SharedRoom() {
  const t = useT(sharedMessages);
  const [room, setRoom] = useState<SharedRoomSample>(demoSharedRoom);
  const [ending, setEnding] = useState(false);
  const [notice, setNotice] = useState("");
  const cancelEnd = useCallback(() => setEnding(false), []);
  const ended = room.status === "ended";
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

export default function SharedScreen() {
  const t = useT(sharedMessages);
  const { demo } = useRuntime();
  if (demo) return <SharedRoom />;
  return (
    <main className="main" style={{ padding: 28 }}>
      <h1 className="sr">{t("unavailableTitle")}</h1>
      <StateNotice
        title={t("unavailableTitle")}
        body={t("unavailableBody")}
        action={
          <Link className="btn" to="/chat">
            {t("backToChat")}
          </Link>
        }
      />
    </main>
  );
}
