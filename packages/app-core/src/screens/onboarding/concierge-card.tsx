import { channelFacebookUrl, channelZaloUrl, Icon, mascotConciergeUrl } from "@dewee/ui";
import { type FormEvent, useId, useState } from "react";
import { Link } from "react-router";
import { OFF_STYLE, OffButton } from "../../features/start/off-control";
import { useT } from "../../runtime";
import { conciergeMessages } from "./concierge-messages";
import { readiness, type SetupStep } from "./onboarding-logic";

const REPLY_MAX = 500;

function DoneCard({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="card pad row" style={{ background: "var(--success-soft)" }}>
      <span style={{ color: "var(--success)" }}>
        <Icon name="check" size={18} strokeWidth={2.4} />
      </span>
      <div className="grow">
        <b>{title}</b>
        <div className="small sub">{hint}</div>
      </div>
    </div>
  );
}

/**
 * Setup Concierge (demo). The real Concierge is server-owned; here it shows the
 * designed setup cards with sample readiness and echoes replies with a demo note.
 */
export default function ConciergeCard({ userName, workspace }: { userName: string; workspace: string | null }) {
  const t = useT(conciergeMessages);
  const channelNote = useId();
  const waitingNote = useId();
  const [draft, setDraft] = useState("");
  const [thread, setThread] = useState<{ id: number; from: "you" | "concierge"; text: string }[]>([]);
  const steps: SetupStep[] = [
    { id: "workspace", done: workspace !== null },
    { id: "provider", done: workspace !== null },
    { id: "teammates", done: workspace !== null },
    { id: "channel", done: false },
    { id: "apps", done: false },
  ];
  const { ready, total } = readiness(steps);
  const send = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim().slice(0, REPLY_MAX);
    if (!text || workspace === null) return;
    setThread((m) => [...m, { id: m.length, from: "you", text }, { id: m.length + 1, from: "concierge", text: t("demoReply") }]);
    setDraft("");
  };
  return (
    <section className="card float" style={{ width: "100%", maxWidth: 640, overflow: "hidden" }} aria-labelledby="concierge-title">
      <div className="row" style={{ padding: "14px 18px", borderBottom: "1px solid var(--rule)" }}>
        <img className="mascot" src={mascotConciergeUrl} alt="" aria-hidden="true" style={{ width: 44 }} />
        <div className="grow">
          <b id="concierge-title">{t("concierge")}</b>
          <div className="small muted">{t("resumes")}</div>
        </div>
        <span className="mono small muted">{t("ready", { ready, total })}</span>
      </div>
      <div className="col" style={{ padding: 18, gap: 12 }} aria-live="polite">
        {workspace === null ? (
          <p id={waitingNote} className="sub" style={{ margin: 0 }}>
            {t("conciergeWaiting")}
          </p>
        ) : (
          <>
            <p style={{ margin: 0 }}>{t("greeting", { name: userName, workspace })}</p>
            <DoneCard title={t("providerDone")} hint={t("providerHint")} />
            <DoneCard title={t("teammatesDone")} hint={t("teammatesHint")} />
            <div className="card pad row wrap" style={{ border: "1.5px solid var(--accent)" }}>
              <span className="app-ic img" aria-hidden="true" style={{ width: 30, height: 30 }}>
                <img src={channelZaloUrl} alt="" />
              </span>
              <span className="app-ic img" aria-hidden="true" style={{ width: 30, height: 30 }}>
                <img src={channelFacebookUrl} alt="" />
              </span>
              <div className="grow" style={{ minWidth: 160 }}>
                <b>{t("channel")}</b>
                <div className="small sub">{t("channelHint")}</div>
                <div id={channelNote} className="small muted">
                  {t("channelUnavailable")}
                </div>
              </div>
              <OffButton variant="primary" label={t("connect")} reasonId={channelNote} />
            </div>
            <div className="card pad row" style={{ borderStyle: "dashed" }}>
              <span className="muted" aria-hidden="true">
                ○
              </span>
              <div className="grow">
                <b className="sub">{t("apps")}</b>
                <div className="small muted">{t("appsHint")}</div>
              </div>
              <Link className="btn btn-sm" to="/apps">
                {t("choose")}
              </Link>
            </div>
            <div className="row wrap">
              <span className="sign">{t("almost")}</span>
              <span className="small muted">{t("ownersOnly")}</span>
            </div>
            {thread.map((m) => (
              <div key={m.id} className="s13" style={m.from === "you" ? { alignSelf: "flex-end", maxWidth: "80%" } : { maxWidth: "80%" }}>
                <span className="small muted">{m.from === "you" ? t("you") : t("concierge")}</span>
                <div
                  className={m.from === "you" ? "card pad" : "sub"}
                  style={m.from === "you" ? { background: "var(--accent-soft)" } : undefined}
                >
                  {m.text}
                </div>
              </div>
            ))}
          </>
        )}
      </div>
      <form className="row" style={{ padding: "12px 18px", borderTop: "1px solid var(--rule)" }} onSubmit={send}>
        <input
          aria-label={t("replyLabel")}
          className="input grow"
          placeholder={t("replyPlaceholder")}
          value={draft}
          maxLength={REPLY_MAX}
          readOnly={workspace === null}
          aria-disabled={workspace === null ? true : undefined}
          aria-describedby={workspace === null ? waitingNote : undefined}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="submit"
          className="btn-p"
          disabled={workspace !== null && !draft.trim()}
          aria-disabled={workspace === null ? true : undefined}
          aria-describedby={workspace === null ? waitingNote : undefined}
          style={workspace === null ? OFF_STYLE : undefined}
        >
          {t("send")}
        </button>
      </form>
    </section>
  );
}
