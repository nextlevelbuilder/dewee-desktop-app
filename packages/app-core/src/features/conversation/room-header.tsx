import { DemoBadge, Icon, OverflowText } from "@dewee/ui";
import { Link } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { useDocumentTitle } from "../../shared/use-document-title";
import { shellMessages } from "../../shell/messages";
import type { DemoRoom } from "./demo-store";
import { FindButton } from "./find-in-conversation";
import { LiveVoice } from "./live-voice";
import { roomMessages } from "./messages";
import { SelectButton } from "./select-messages";
import { OffButton } from "./ui-helpers";

/** Room header: name, membership summary, routing rule, Tasks / Files / Workbench. */
export function RoomHeader({
  title,
  room,
  taskCount,
  compact,
  onOpenApps,
  liveTarget,
}: {
  title: string;
  room?: DemoRoom;
  taskCount: number;
  compact?: boolean;
  onOpenApps?(): void;
  liveTarget?: { agentId: string; sessionKey: string };
}) {
  const t = useT(roomMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  useDocumentTitle(title);
  if (compact) {
    return (
      <div className="row cv-head">
        <Link to="/chat" className="btn-g" aria-label={t("backToList")} title={t("backToList")}>
          <Icon name="back" size={18} />
        </Link>
        {/* Focusable from script only: closing the mini-app sheet without its opener lands here. */}
        <h1 tabIndex={-1} className="grow s13 cv-title cv-title-sm" style={{ margin: 0, fontSize: 15 }}>
          <OverflowText text={title} below=".cv-head" />
        </h1>
        {demo && <DemoBadge label={ts("demo")} title={ts("demoTitle")} />}
        {liveTarget && <LiveVoice target={liveTarget} compact />}
        <FindButton compact />
        <SelectButton compact />
        {onOpenApps && (
          <button type="button" className="btn-g" aria-label={t("openMiniApps")} title={t("openMiniApps")} onClick={onOpenApps}>
            <Icon name="apps" size={18} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="row wrap cv-head">
      <div className="grow cv-head-main">
        <div className="row cv-title-row" style={{ gap: 8 }}>
          <h1 className="h2 cv-title" style={{ fontSize: 22, margin: 0 }}>
            <OverflowText text={title} below=".cv-head" />
          </h1>
          {demo && <DemoBadge label={ts("demo")} title={ts("demoTitle")} />}
        </div>
        {room && (
          <div className="small muted">
            {t("roomMeta", {
              people: room.people,
              agents: room.agents,
              visibility: room.visibility === "private" ? t("private") : t("workspace"),
            })}
          </div>
        )}
      </div>
      {/* One group, so the actions move below the name together; inside it they wrap only when even a line of their own is too narrow. */}
      <div className="row wrap cv-head-actions">
        {liveTarget && <LiveVoice target={liveTarget} />}
        <FindButton />
        <SelectButton />
        <Link className="btn btn-sm" to="/tasks">
          {t("tasks", { n: taskCount })}
        </Link>
        <OffButton reason={t("filesOff")}>{t("files")}</OffButton>
        <Link className="btn btn-sm" to="/workbench">
          {t("workbench")}
        </Link>
      </div>
    </div>
  );
}
