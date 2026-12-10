import { defineMessages } from "@dewee/core";
import { logoUrl } from "@dewee/ui";
import { ChatRoom } from "../../features/conversation/room";
import { useConversationSamples } from "../../features/conversation/samples";
import { COMPACT_QUERY, useMediaQuery } from "../../features/conversation/ui-helpers";
import { useT } from "../../runtime";
import "../../features/conversation/conversation.css";

const compactMessages = defineMessages({
  en: {
    eyebrow: "— Narrow window · 390 px",
    titleA: "Same app,",
    titleEm: "side of the screen.",
    body: "Docked next to Excel or a browser. The rail becomes a bottom bar; mini-apps open as sheets.",
    frame: "Room at 390 px wide",
  },
  vi: {
    eyebrow: "— Cửa sổ hẹp · 390 px",
    titleA: "Cùng một ứng dụng,",
    titleEm: "nằm gọn bên cạnh.",
    body: "Đặt cạnh Excel hoặc trình duyệt. Thanh điều hướng chuyển xuống dưới; mini-app mở dạng trang trượt.",
    frame: "Phòng ở chiều rộng 390 px",
  },
});

/**
 * Narrow window (design board 31). On a phone or a docked 390 px window this is the room
 * itself in compact mode; on wider windows it previews that layout in a 390 px frame.
 */
export default function CompactScreen() {
  const t = useT(compactMessages);
  const narrow = useMediaQuery(COMPACT_QUERY);
  const roomId = useConversationSamples().samples?.COMPACT_ROOM_ID;
  if (narrow) return <ChatRoom forceCompact roomId={roomId} />;
  return (
    <main className="main" style={{ background: "var(--paper-2)", position: "relative", overflow: "auto" }}>
      <div className="row wrap" style={{ padding: "28px 32px", gap: 30, alignItems: "flex-start" }}>
        <div className="col" style={{ maxWidth: 320, gap: 12 }}>
          <span className="brand">
            <img src={logoUrl} alt="" />
            <b>dewee</b>
          </span>
          <div className="eyebrow">{t("eyebrow")}</div>
          <h1 className="h1" style={{ fontSize: 32, margin: 0 }}>
            {t("titleA")} <span className="em">{t("titleEm")}</span>
          </h1>
          <p className="sub" style={{ margin: 0 }}>
            {t("body")}
          </p>
        </div>
        <section
          className="card float cv-frame"
          aria-label={t("frame")}
          style={{
            width: 390,
            height: 780,
            maxHeight: "calc(100vh - 140px)",
            minHeight: 560,
            display: "flex",
            overflow: "hidden",
            position: "relative",
            borderRadius: 22,
          }}
        >
          <ChatRoom forceCompact roomId={roomId} />
        </section>
      </div>
    </main>
  );
}
