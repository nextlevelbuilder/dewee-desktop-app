import { formatDateTime } from "@dewee/core";
import { Avatar, ProgressBar } from "@dewee/ui";
import { useId, useState } from "react";
import { Link } from "react-router";
import type { BoardCard } from "../../features/work/board";
import { useWorkScope } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import { GuardedButton, StatusChip } from "../../features/work/parts";
import { type ReviewLinkState, reviewLinkState } from "../../features/work/return-path";
import { useWorkSamples } from "../../features/work/samples";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { tasksMessages } from "./messages";

export function cardHref(card: BoardCard): string {
  if (card.source === "approval") return `/inbox?review=${encodeURIComponent(card.id)}`;
  const base = `/tasks/${encodeURIComponent(card.id)}`;
  return card.source === "team" && card.teamId ? `${base}?team=${encodeURIComponent(card.teamId)}` : base;
}

/**
 * Where a card opens. An approval's Inbox review link is stamped with the signed-in
 * session that opens it, as the conversation approval card does, so the Inbox explains a
 * request decided in the meantime; another session gets the plain Inbox.
 */
export function useCardLink(card: BoardCard): { to: string; state: ReviewLinkState | undefined } {
  const scope = useWorkScope();
  const signedIn = useSession((s) => s.user !== null);
  return { to: cardHref(card), state: card.source === "approval" && signedIn ? reviewLinkState(scope) : undefined };
}

/** Display context for a card; demo framing only when the runtime is a demo. */
export function useCardContext(card: BoardCard) {
  const { demo } = useRuntime();
  const tw = useT(workMessages);
  const samples = useWorkSamples();
  const a = card.source === "approval" ? samples?.DEMO_APPROVAL_CONTEXT[card.id] : undefined;
  const c = samples?.DEMO_TASK_CONTEXT[card.id];
  // Agent keys are identifiers, not names: a neutral label stands in for them.
  const agent = a?.agent ?? c?.agent ?? (card.agentKey ? tw("agent") : undefined);
  return {
    ref: card.ref ?? a?.ref ?? c?.ref,
    agent,
    who: agent && (a || c?.forYou) ? tw("agentFor", { agent, who: tw("you") }) : agent,
    durable: !!c?.durable,
    devbox: !!c?.devbox,
    acceptedBy: c?.acceptedBy,
    demo,
  };
}

export function TaskCard({ card }: { card: BoardCard }) {
  const t = useT(tasksMessages);
  const tw = useT(workMessages);
  const locale = useLocale();
  const ctx = useCardContext(card);
  const link = useCardLink(card);
  const [decided, setDecided] = useState<"accepted" | "changes" | null>(null);
  const offId = useId();

  if (ctx.acceptedBy) {
    return (
      <div className="card pad row drum-corner">
        <span className="seal" aria-hidden="true" style={{ display: "grid", placeItems: "center", flex: "none" }}>
          10
        </span>
        <div>
          <b>
            <Link to={link.to} state={link.state}>
              {card.title}
            </Link>
          </b>
          <div className="small muted">{t("acceptedBy", { ref: ctx.ref ?? "", who: ctx.acceptedBy })}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="card pad col lift" style={{ gap: 8 }}>
      <div className="row">
        {ctx.ref && <span className="mono small muted">{ctx.ref}</span>}
        <span style={{ marginLeft: "auto" }}>
          <StatusChip status={card.status} />
        </span>
      </div>
      <b>
        <Link to={link.to} state={link.state} style={{ color: "inherit" }}>
          {card.title}
        </Link>
      </b>
      {ctx.who && (
        <div className="row small sub">
          <Avatar small kind="agent" name={ctx.agent ?? "A"} />
          {ctx.who}
          {ctx.devbox && ` · ${t("devbox")}`}
        </div>
      )}
      {card.expiresAt && <div className="small muted">{tw("expires", { time: formatDateTime(card.expiresAt, locale) })}</div>}
      {card.progress !== undefined && <ProgressBar value={card.progress} label={`${t("progress")}: ${card.title}`} />}
      {card.step && card.status !== "approval" && <div className="small muted">{card.step}</div>}
      {ctx.durable && <div className="small muted">{t("durable")}</div>}
      {card.status === "review" &&
        (decided ? (
          <span className="small" role="status">
            {decided === "accepted" ? t("accept") : t("changes")} · <span className="muted">{tw("demoOnly")}</span>
          </span>
        ) : (
          <div className="col" style={{ gap: 4 }}>
            <div className="row">
              <GuardedButton small blocked={!ctx.demo} describedBy={offId} onClick={() => setDecided("changes")}>
                {t("changes")}
              </GuardedButton>
              <GuardedButton small variant="success" blocked={!ctx.demo} describedBy={offId} onClick={() => setDecided("accepted")}>
                {t("accept")}
              </GuardedButton>
            </div>
            {!ctx.demo && (
              <span id={offId} className="small muted">
                {t("acceptOff")}
              </span>
            )}
          </div>
        ))}
    </div>
  );
}
