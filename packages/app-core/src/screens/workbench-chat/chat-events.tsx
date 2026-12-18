import { avatarInitials, Icon, Tag } from "@dewee/ui";
import { Link } from "react-router";
import type { DemoSamples } from "../../features/agents/samples";
import { OffButton } from "../../features/agents/ui";
import { useLocale, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { workbenchChatMessages } from "./messages";

/**
 * Sample structured coding-agent events. The command approval is drawn but
 * cannot be answered: its buttons are switched off (focusable, no handler) and
 * point at the off notice.
 */
export function ChatEvents({ chat: c, offId }: { chat: DemoSamples["demoCodingChat"]; offId: string }) {
  const t = useT(workbenchChatMessages);
  const user = useSession((s) => s.user?.name ?? "");
  const locale = useLocale();
  return (
    <>
      <div className="msg">
        <span className="av av-o" aria-hidden="true">
          {avatarInitials(user, locale)}
        </span>
        <div className="grow">
          <div className="who">
            <b>{user}</b>
          </div>
          <p>{c.instruction}</p>
        </div>
      </div>
      <div className="msg">
        <span className="av av-a" aria-hidden="true">
          {c.avatar}
        </span>
        <div className="grow">
          <div className="who">
            <b>{c.runtime}</b>
          </div>
          <div className="col" style={{ gap: 8, marginTop: 4 }}>
            <div className="card pad mono small ak-term">
              {c.events.map((e) => (
                <div key={e.id} className="muted">
                  ▸ {e.text}
                </div>
              ))}
              <div className="ak-pass">▸ {c.testResult}</div>
            </div>
            <section
              className="widget drum-corner"
              aria-label={t("approvalTitle")}
              style={{ border: "1.5px solid var(--accent)", maxWidth: "none" }}
            >
              <div className="col" style={{ padding: 14, gap: 8 }}>
                <div className="row small" style={{ color: "var(--accent-ink)", fontWeight: 600, gap: 6 }}>
                  <Icon name="shield" size={14} strokeWidth={2} />
                  {t("approvalTitle")}
                </div>
                <code className="mono s13 ak-term" style={{ borderRadius: 8, padding: "8px 10px", display: "block" }}>
                  {c.command}
                </code>
                <div className="small muted">{t("approvalScope", { owner: user, host: c.networkAllow })}</div>
                <div className="row wrap">
                  <OffButton className="btn-p" describedBy={offId}>
                    {t("runOnce")}
                  </OffButton>
                  <OffButton className="btn" describedBy={offId}>
                    {t("allowSession")}
                  </OffButton>
                  <OffButton className="btn-d" describedBy={offId}>
                    {t("deny")}
                  </OffButton>
                </div>
              </div>
            </section>
            <Link to="/review" className="card pad row" style={{ textDecoration: "none", color: "var(--ink)" }}>
              <Tag>{t("artifact")}</Tag>
              <span className="grow">
                {t("artifactDiff", { files: c.artifact.files, added: c.artifact.added, removed: c.artifact.removed })}
              </span>
              <span className="small">{t("review")}</span>
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
