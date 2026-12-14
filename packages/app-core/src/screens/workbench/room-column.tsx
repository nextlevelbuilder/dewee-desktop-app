import { avatarInitials, StateNotice, Tag } from "@dewee/ui";
import { Link } from "react-router";
import type { DemoSamples } from "../../features/agents/samples";
import { useLocale, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { workbenchMessages } from "./messages";

/** The room the Workbench sits beside. Sample conversation only in demo builds. */
export function RoomColumn({ room, onFocusTerminal }: { room?: DemoSamples["demoRoom"]; onFocusTerminal: () => void }) {
  const t = useT(workbenchMessages);
  const user = useSession((s) => s.user?.name ?? "");
  const locale = useLocale();
  return (
    <section className="ak-wb-room" aria-label={room ? `# ${room.name}` : t("title")}>
      {!room ? (
        <div style={{ padding: 20 }}>
          <StateNotice
            title={t("noRoomTitle")}
            body={t("noRoomBody")}
            action={
              <Link className="btn" to="/chat">
                {t("openChat")}
              </Link>
            }
          />
        </div>
      ) : (
        <>
          <div className="row" style={{ padding: "12px 20px", borderBottom: "1px solid var(--rule)" }}>
            <div className="grow">
              <h2 className="h2" style={{ fontSize: 22 }}>
                # {room.name}
              </h2>
              <div className="small muted">{t("people", { n: room.members, agent: room.agent })}</div>
            </div>
          </div>
          <div className="col" style={{ flex: 1, padding: "18px 20px", gap: 16 }}>
            <div className="msg">
              <span className="av av-o" aria-hidden="true">
                {avatarInitials(user, locale)}
              </span>
              <div className="grow">
                <div className="who">
                  <b>{user}</b> <span className="muted">{room.requestTime}</span>
                </div>
                <p>{room.request}</p>
              </div>
            </div>
            <div className="msg">
              <span className="av av-a" aria-hidden="true">
                {avatarInitials(room.agent, locale)}
              </span>
              <div className="grow">
                <div className="who row" style={{ gap: 6 }}>
                  <b>{room.agent}</b>
                  <Tag>{t("agentTag")}</Tag>
                  <span className="muted">
                    {room.resultTime} · {t("devboxLabel")}
                  </span>
                </div>
                <div className="widget" style={{ marginTop: 6 }}>
                  <div className="col" style={{ padding: "12px 14px", gap: 4 }}>
                    <b>{t("fixFound")}</b>
                    <div className="s13 sub">{t("fixDetail", { file: room.resultFile, n: room.testsPassed })}</div>
                    <div className="row wrap" style={{ marginTop: 6 }}>
                      <Link className="btn-p" to="/review">
                        {t("reviewDiff")}
                      </Link>
                      <button type="button" className="btn" onClick={onFocusTerminal}>
                        {t("openInWorkbench")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div style={{ padding: "10px 20px 16px" }}>
            <Link className="card row" to="/chat" style={{ padding: "12px 14px", color: "var(--ink-3)", textDecoration: "none" }}>
              {t("messageRoom", { room: room.name })}
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
