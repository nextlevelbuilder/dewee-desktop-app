import { Chip } from "@dewee/ui";
import { useEffect, useId, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { useConsoleOrigin } from "../start/sign-in-adapter";
import { consoleChatUrl, INFO_KINDS, type SetupCard, type SetupCardStatus } from "./setup-card";
import { setupCardMessages } from "./setup-card-messages";

const TONE = { pending: "warn", resolved: "ok", cancelled: undefined, expired: undefined, failed: "bad" } as const satisfies Record<
  SetupCardStatus,
  string | undefined
>;

/** The longest delay a timer takes (2^31 - 1 ms). */
const MAX_DELAY = 2_147_483_647;

/** The card's status, turning to expired once its time passes: no later frame says so. */
function useShownStatus(card: SetupCard): SetupCardStatus | null {
  const [now, setNow] = useState(Date.now);
  const until = card.supported && card.status === "pending" ? card.expiresAt : null;
  useEffect(() => {
    if (until === null || until <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(until - now, MAX_DELAY));
    return () => clearTimeout(timer);
  }, [until, now]);
  if (!card.supported) return null;
  return until !== null && until <= now ? "expired" : card.status;
}

/**
 * A setup card the agent showed, display only: nothing here answers or approves it. The one action
 * opens this conversation in the console of the signed-in server, where the card can be answered.
 */
export function SetupCardView({ card }: { card: SetupCard }) {
  const t = useT(setupCardMessages);
  const { openExternal } = useRuntime();
  const titleId = useId();
  const href = consoleChatUrl(
    useConsoleOrigin(),
    useSession((s) => s.workspace?.id),
    card.sessionKey,
  );
  const status = useShownStatus(card);
  // An open card that only shows progress or a next step is under way, not waiting for an answer.
  const active = status === "pending" && card.supported && INFO_KINDS.has(card.kind);
  const open = !active && (status === null || status === "pending");
  return (
    <section className="card pad col" aria-labelledby={titleId} style={{ maxWidth: 560, marginTop: 6, gap: 8 }}>
      <div className="row wrap small" style={{ gap: 8 }}>
        <span className="muted">{card.supported ? t(`kind.${card.kind}`) : t("card")}</span>
        {status && <Chip tone={active ? undefined : TONE[status]}>{t(active ? "status.active" : `status.${status}`)}</Chip>}
      </div>
      <b id={titleId} style={{ overflowWrap: "anywhere" }}>
        {card.supported ? card.title : t("unsupportedTitle")}
      </b>
      {card.supported && card.body && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{card.body}</div>}
      {active && <div className="small sub">{t("activeNote")}</div>}
      {open && <div className="small sub">{card.supported ? t("note") : t("unsupportedBody")}</div>}
      {href ? (
        <div>
          <a
            className={open ? "btn-p btn-sm" : "btn btn-sm"}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              openExternal(href);
            }}
            // A middle click goes the same way, not to the web view's own new-window handling.
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              openExternal(href);
            }}
          >
            {open ? t("continue") : t("view")}
          </a>
        </div>
      ) : (
        open && <div className="small sub">{t("noLink")}</div>
      )}
    </section>
  );
}
