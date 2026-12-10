import { formatTime } from "@dewee/core";
import { Avatar, Button, Chip, mascotUrl } from "@dewee/ui";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useSecondsLeft } from "../../features/start/countdown";
import { useLocale, useT } from "../../runtime";
import { statesReferenceMessages } from "./reference-messages";

/** A fixed clock time today, so the catalog reads the same whenever it is opened. */
export function sampleTime(h: number, m: number): Date {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d;
}

function WifiIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="M2 9a15 15 0 0 1 20 0M5 13a10 10 0 0 1 14 0M8.5 16.5a5 5 0 0 1 7 0M12 20h.01" />
    </svg>
  );
}

export function OfflineCard() {
  const t = useT(statesReferenceMessages);
  const [deadline, setDeadline] = useState(() => Date.now() + 4000);
  const [failed, setFailed] = useState<"failed" | "queued" | "deleted">("failed");
  const seconds = useSecondsLeft(deadline) ?? 0;
  return (
    <div className="card" style={{ overflow: "hidden" }}>
      <div
        className="row wrap"
        role="status"
        style={{ padding: "10px 14px", background: "var(--warning-soft)", color: "var(--warning-ink)" }}
      >
        <WifiIcon />
        <b className="s13">{t("offline")}</b>
        <span className="small grow">{seconds > 0 ? t("reconnectingIn", { n: seconds }) : t("reconnectingNow")}</span>
        <Button small onClick={() => setDeadline(Date.now() + 4000)}>
          {t("retry")}
        </Button>
      </div>
      <div className="col pad">
        <div className="msg">
          <Avatar name={t("you")} small />
          <div className="grow">
            <p className="s13">{t("queuedText")}</p>
            <div className="small muted">{t("queued")}</div>
          </div>
        </div>
        {failed === "deleted" ? (
          <div className="small muted" role="status">
            {t("deleted")}
          </div>
        ) : (
          <div className="msg">
            <Avatar name={t("you")} small />
            <div className="grow">
              <p className="s13">{t("failedText")}</p>
              {failed === "queued" ? (
                <div className="small muted">{t("queued")}</div>
              ) : (
                <div className="row small" style={{ gap: 4, color: "var(--danger)" }}>
                  {t("failed")} ·
                  <Button variant="ghost" small onClick={() => setFailed("queued")}>
                    {t("retry")}
                  </Button>
                  ·
                  <Button variant="ghost" small onClick={() => setFailed("deleted")}>
                    {t("delete")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Notice({ title, body, children }: { title: string; body: string; children: ReactNode }) {
  return (
    <div className="card pad col" style={{ gap: 8 }}>
      <b>{title}</b>
      <div className="s13 sub">{body}</div>
      <div className="row wrap">{children}</div>
    </div>
  );
}

export function AccessRemovedCard() {
  const t = useT(statesReferenceMessages);
  const locale = useLocale();
  return (
    <Notice title={t("accessTitle")} body={t("accessBody", { time: formatTime(sampleTime(10, 5), locale) })}>
      <Link className="btn" to="/chat">
        {t("yourRooms")}
      </Link>
      <Link className="btn-g" to="/members">
        {t("askAdmin")}
      </Link>
    </Notice>
  );
}

export function SessionEndedCard() {
  const t = useT(statesReferenceMessages);
  return (
    <Notice title={t("sessionTitle")} body={t("sessionBody")}>
      <Link className="btn-p" to="/login">
        {t("signIn")}
      </Link>
    </Notice>
  );
}

export function AgentFailedCard() {
  const t = useT(statesReferenceMessages);
  const [outcome, setOutcome] = useState<"failed" | "retrying" | "cancelled">("failed");
  return (
    <div className="card pad col">
      <div className="row wrap">
        <Chip tone={outcome === "failed" ? "bad" : outcome === "retrying" ? "accent" : "neutral"}>
          {outcome === "failed" ? t("agentFailed") : outcome === "retrying" ? t("retrying") : t("cancelled")}
        </Chip>
        <b>{t("agentTitle")}</b>
      </div>
      <div className="s13 sub">{t("agentBody")}</div>
      <div className="row wrap">
        <Button disabled={outcome !== "failed"} onClick={() => setOutcome("retrying")}>
          {t("retryNow")}
        </Button>
        <Button variant="ghost" disabled={outcome === "cancelled"} onClick={() => setOutcome("cancelled")}>
          {t("cancelTask")}
        </Button>
      </div>
      <details className="small muted">
        <summary>{t("technical")}</summary>
        <span className="mono">{t("trace", { id: "tr_9a01" })}</span>
      </details>
    </div>
  );
}

export function PausedCard() {
  const t = useT(statesReferenceMessages);
  return (
    <div className="card pad col">
      <div className="row wrap">
        <Chip tone="warn">{t("pausedChip")}</Chip>
        <b>{t("pausedTitle")}</b>
      </div>
      <div className="s13 sub">{t("pausedBody")}</div>
      <div className="row">
        <Link className="btn" to="/apps/agentbrain/install">
          {t("review")}
        </Link>
      </div>
    </div>
  );
}

export function EmptyCard() {
  const t = useT(statesReferenceMessages);
  return (
    <div
      className="card col"
      style={{ alignItems: "center", textAlign: "center", padding: "26px 20px", position: "relative", overflow: "hidden" }}
    >
      <span className="drum-face" aria-hidden="true" style={{ width: 420, top: -200 }} />
      <img className="mascot" src={mascotUrl} alt="" aria-hidden="true" style={{ width: 84, position: "relative" }} />
      <b className="h2" style={{ position: "relative" }}>
        {t("emptyTitle")}
      </b>
      <div className="s13 sub" style={{ maxWidth: "40ch", position: "relative" }}>
        {t("emptyBody")}
      </div>
      <div className="row" style={{ position: "relative" }}>
        <Link className="btn" to="/tasks">
          {t("templates")}
        </Link>
        <Link className="btn-p" to="/tasks">
          {t("newTask")}
        </Link>
      </div>
    </div>
  );
}
