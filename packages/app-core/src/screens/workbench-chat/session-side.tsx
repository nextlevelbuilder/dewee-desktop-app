import { Chip, ProgressBar } from "@dewee/ui";
import { Link } from "react-router";
import { demoDevbox } from "../../features/agents/demo-samples";
import { useRuntime, useT } from "../../runtime";
import { workbenchChatMessages } from "./messages";

/** DevBox sessions and resources. Sample-only: no DevBox method is allowlisted in this build. */
export function SessionSide() {
  const t = useT(workbenchChatMessages);
  const { demo } = useRuntime();
  return (
    <nav className="side ak-side" aria-label={t("sessions")} style={{ padding: "16px 12px" }}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {demo ? t("sessionsOf", { box: demoDevbox.name }) : t("sessions")}
      </div>
      {!demo ? (
        <div className="small muted" style={{ padding: "0 10px" }}>
          {t("noSessions")}
        </div>
      ) : (
        <>
          {demoDevbox.sessions.map((s) => {
            const on = s.mode === "CHAT";
            return (
              <Link
                key={s.id}
                className={on ? "list-i on" : "list-i"}
                to={s.mode === "CHAT" ? "/workbench/chat" : "/workbench"}
                aria-current={on ? "page" : undefined}
              >
                <span className="tag">{s.mode}</span>
                <span className="grow">{s.runtime}</span>
                {s.state === "needs-you" ? <Chip>{t("needs-you")}</Chip> : <span className="small muted">{t(s.state)}</span>}
              </Link>
            );
          })}
          <div className="card pad small" style={{ margin: "16px 10px 0" }}>
            <b>{t("devbox")}</b>
            <div className="muted">
              {t("resources", { cpu: demoDevbox.vcpu, mem: demoDevbox.memoryGb, disk: demoDevbox.diskPct, idle: demoDevbox.idleSleepMin })}
            </div>
            <div style={{ marginTop: 8 }}>
              <ProgressBar value={demoDevbox.diskPct} color="var(--bronze)" label={t("diskUsed")} />
            </div>
          </div>
        </>
      )}
    </nav>
  );
}
