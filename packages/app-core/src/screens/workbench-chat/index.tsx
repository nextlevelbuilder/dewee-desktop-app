import { formatShortcut, Kbd } from "@dewee/ui";
import { useId } from "react";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { useDemoSamples } from "../../features/agents/samples";
import { LaneDemoBadge } from "../../features/agents/ui";
import { DarkSurface, WorkbenchOffNotice } from "../../features/agents/workbench-surface";
import { useT } from "../../runtime";
import { ChatEvents } from "./chat-events";
import { workbenchChatMessages } from "./messages";
import { SessionSide } from "./session-side";

/**
 * Board 15: structured coding-agent chat in a DevBox. Dark in this build: no
 * runtime is attached, approvals cannot be answered and the composer is off.
 */
export default function WorkbenchChatScreen() {
  const t = useT(workbenchChatMessages);
  const tl = useT(laneMessages);
  const { samples } = useDemoSamples();
  const box = samples?.demoDevbox;
  const offId = useId();
  const composerId = useId();
  return (
    <DarkSurface>
      <SessionSide box={box} />
      <main className="main ak-wb-chat">
        <span className="drum-face" aria-hidden="true" style={{ width: 620, right: -240, top: -240 }} />
        <div className="row wrap" style={{ padding: "12px 22px", borderBottom: "1px solid var(--rule)", position: "relative" }}>
          <h1 className="s13" style={{ margin: 0, fontWeight: 600 }}>
            {samples ? samples.demoCodingChat.runtime : t("title")}
          </h1>
          <span className="tag tag-b">{t("structured")}</span>
          {samples && <LaneDemoBadge />}
          <span className="small muted" style={{ flex: "1 1 220px" }}>
            {t("structuredHint")}
          </span>
          <Link className="btn btn-sm" to="/workbench">
            {t("terminalView")}
          </Link>
        </div>
        <WorkbenchOffNotice id={offId} />
        <div
          role="log"
          aria-label={t("events")}
          className="col"
          style={{ flex: 1, padding: "20px 22px", gap: 14, maxWidth: 860, position: "relative" }}
        >
          {samples && <ChatEvents chat={samples.demoCodingChat} offId={offId} />}
        </div>
        <div style={{ padding: "10px 22px 16px", position: "relative" }}>
          <div className="card row" style={{ padding: "12px 14px" }}>
            <label htmlFor={composerId} className="sr">
              {t("composerLabel")}
            </label>
            <textarea
              id={composerId}
              rows={1}
              className="grow ak-off"
              readOnly
              aria-disabled="true"
              aria-describedby={offId}
              placeholder={
                samples
                  ? `${t("composer", { agent: samples.demoCodingChat.runtime, box: samples.demoDevbox.name })} · ${tl("terminalOff")}`
                  : tl("terminalOff")
              }
              style={{ border: 0, background: "transparent", color: "var(--ink-3)" }}
            />
            <Kbd>{formatShortcut("Mod+Enter")}</Kbd>
          </div>
        </div>
      </main>
    </DarkSurface>
  );
}
