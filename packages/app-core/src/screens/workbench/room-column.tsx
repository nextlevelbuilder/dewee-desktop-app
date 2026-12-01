import { StateNotice, Tag } from "@dewee/ui";
import { Link } from "react-router";
import { demoRoom } from "../../features/agents/demo-samples";
import { useRuntime, useT } from "../../runtime";
import { workbenchMessages } from "./messages";

/** The room the Workbench sits beside. Sample conversation only in demo builds. */
export function RoomColumn({ onFocusTerminal }: { onFocusTerminal: () => void }) {
  const t = useT(workbenchMessages);
  const { demo } = useRuntime();
  return (
    <section
      aria-label={demo ? `# ${demoRoom.name}` : t("title")}
      style={{ flex: "1 1 400px", minWidth: 0, display: "flex", flexDirection: "column", borderRight: "1px solid var(--rule)" }}
    >
      {!demo ? (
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
                # {demoRoom.name}
              </h2>
              <div className="small muted">{t("people", { n: 3 })}</div>
            </div>
          </div>
          <div className="col" style={{ flex: 1, padding: "18px 20px", gap: 16 }}>
            <div className="msg">
              <span className="av av-o" aria-hidden="true">
                D
              </span>
              <div className="grow">
                <div className="who">
                  <b>Duy</b> <span className="muted">14:02</span>
                </div>
                <p>{demoRoom.request}</p>
              </div>
            </div>
            <div className="msg">
              <span className="av av-a" aria-hidden="true">
                C
              </span>
              <div className="grow">
                <div className="who row" style={{ gap: 6 }}>
                  <b>Code Agent</b>
                  <Tag>{t("agentTag")}</Tag>
                  <span className="muted">14:03 · {t("devboxLabel")}</span>
                </div>
                <div className="widget" style={{ marginTop: 6 }}>
                  <div className="col" style={{ padding: "12px 14px", gap: 4 }}>
                    <b>{t("fixFound")}</b>
                    <div className="s13 sub">{t("fixDetail", { file: demoRoom.resultFile, n: demoRoom.testsPassed })}</div>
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
              {t("messageRoom", { room: demoRoom.name })}
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
