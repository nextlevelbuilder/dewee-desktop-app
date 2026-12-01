import { Chip, ProgressBar } from "@dewee/ui";
import { Link } from "react-router";
import type { DemoSamples } from "../../features/agents/samples";
import { useT } from "../../runtime";
import { workbenchChatMessages } from "./messages";

/** DevBox sessions and resources. Sample-only: no DevBox method is allowlisted in this build. */
export function SessionSide({ box }: { box?: DemoSamples["demoDevbox"] }) {
  const t = useT(workbenchChatMessages);
  return (
    <nav className="side ak-side" aria-label={t("sessions")} style={{ padding: "16px 12px" }}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {box ? t("sessionsOf", { box: box.name }) : t("sessions")}
      </div>
      {!box ? (
        <div className="small muted" style={{ padding: "0 10px" }}>
          {t("noSessions")}
        </div>
      ) : (
        <>
          {box.sessions.map((s) => {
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
            <div className="muted">{t("resources", { cpu: box.vcpu, mem: box.memoryGb, disk: box.diskPct, idle: box.idleSleepMin })}</div>
            <div style={{ marginTop: 8 }}>
              <ProgressBar value={box.diskPct} color="var(--bronze)" label={t("diskUsed")} />
            </div>
          </div>
        </>
      )}
    </nav>
  );
}
