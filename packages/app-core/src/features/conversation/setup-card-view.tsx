import { Chip } from "@dewee/ui";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { useConsoleOrigin } from "../start/sign-in-adapter";
import { useSecondsUntil } from "./composer";
import { SetupAnsweringContext } from "./setup-answering";
import { ANSWERED_KINDS, consoleChatUrl, INFO_KINDS, type SetupCard, type SetupCardStatus, trustedConsoleUrl } from "./setup-card";
import { SetupCardForm, useAnswerable } from "./setup-card-form";
import { setupCardMessages } from "./setup-card-messages";
import { SignInLink } from "./sign-in-link";
import type { AnswerProblem, AnswerState, SetupAnswering } from "./use-setup-actions";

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

/** Problems the same person cannot answer their way out of here. */
const ENDS: ReadonlySet<AnswerProblem> = new Set<AnswerProblem>(["forbidden", "scope", "gone", "off", "signed-out"]);

/** What is said about the last answer to an open card. */
function AnswerNote({ state, wait }: { state: AnswerState | undefined; wait: number }) {
  const t = useT(setupCardMessages);
  let words = "";
  if (state?.phase === "problem")
    words = t(state.problem === "limited" && wait === 0 ? "problem.limitOver" : `problem.${state.problem}`, { seconds: wait });
  else if (state) words = t(`answer.${state.phase}`);
  // Always present, so a screen reader hears the words arrive. The seconds are only shown.
  return (
    <div role="status" className="small" style={{ display: words ? undefined : "none" }}>
      {words}
      {wait > 0 && <span aria-hidden="true"> {t("waitSeconds", { seconds: wait })}</span>}
    </div>
  );
}

/**
 * How handing the card's stored answer to the agent stands; undefined when nothing is to be said.
 * An answer the server says is owed is not spoken of during a run: that run may be the one taking it.
 * Neither is one the server accepted, until its run ended without a word of how.
 */
function shownHandOver(card: SetupCard, setup: SetupAnswering) {
  const state = setup.handOvers[card.id]?.state ?? (card.supported && card.owed && !setup.running ? "offered" : undefined);
  if (state === "taking") return setup.running ? undefined : "sending";
  return state === "answering" || state === "done" ? undefined : state;
}

/** Whether the agent has a stored answer, and handing it over again when it may not. */
function HandOverNote({ card, setup, state }: { card: SetupCard; setup: SetupAnswering; state: ReturnType<typeof shownHandOver> }) {
  const t = useT(setupCardMessages);
  if (!state) return null;
  return (
    <div className="row wrap small">
      <span role="status">{t(`handOver.${state}`)}</span>
      {state === "offered" && (
        <button type="button" className="btn btn-sm" onClick={() => setup.handOver(card.id)}>
          {t("tellAgent")}
        </button>
      )}
    </div>
  );
}

/**
 * A setup card the agent showed. In the person's own conversation, while the workspace takes
 * answers here, an open card of a kind this app knows has its fields; any other card opens the
 * console of the signed-in server, where it can be answered. Elsewhere it is only shown.
 */
export function SetupCardView({ card }: { card: SetupCard }) {
  const t = useT(setupCardMessages);
  const { openExternal } = useRuntime();
  const titleId = useId();
  const answering = useContext(SetupAnsweringContext);
  const setup = answering === "sign-in" ? null : answering;
  const origin = useConsoleOrigin();
  const state = setup?.answers[card.id];
  const conversation = consoleChatUrl(
    origin,
    useSession((s) => s.workspace?.id),
    card.sessionKey,
  );
  const href = (state?.phase === "console" && trustedConsoleUrl(origin, state.url)) || conversation;
  const status = useShownStatus(card);
  // An open card that only shows progress or a next step is under way, not waiting for an answer.
  const active = status === "pending" && card.supported && INFO_KINDS.has(card.kind);
  const open = !active && (status === null || status === "pending");
  const ask = card.supported ? card.ask : undefined;
  const answerable = useAnswerable(ask);
  const wait = useSecondsUntil(state?.phase === "problem" ? state.retryAt : undefined);
  const ended = state?.phase === "console" || (state?.phase === "problem" && ENDS.has(state.problem));
  const asking = !!setup && !!ask && answerable && open && !ended;
  const listed = !!setup?.cards.some((l) => l.card.id === card.id);
  const busy = state?.phase === "sending" || state?.phase === "checking" || wait > 0;

  const handOver = setup && status === "resolved" ? shownHandOver(card, setup) : undefined;
  const signIn = answering === "sign-in" && open && card.supported && ANSWERED_KINDS.has(card.kind);
  /** The last answer's outcome and the card could not be read: a button reads it again, in place of the one that sends. */
  const unread = state?.phase === "unverified";
  /** The card's own controls, which go once used: its fields, the button that reads it again, or the one that tells the agent. */
  const controls = asking ? (unread ? "check" : "fields") : handOver === "offered" ? "tell" : null;

  // When the focused one goes (used here, or answered elsewhere), also for another kind, focus
  // stays on the card.
  const section = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const had = useRef(controls);
  useLayoutEffect(() => {
    const lost = focused.current && !section.current?.contains(document.activeElement);
    if (had.current && had.current !== controls && lost) section.current?.focus();
    had.current = controls;
  }, [controls]);

  const note = !card.supported
    ? t("unsupportedBody")
    : !setup
      ? t(signIn ? "problem.scope" : "note")
      : state?.phase === "console" || ended
        ? null
        : !listed && setup.loading
          ? t("loading")
          : t("consoleNote");
  return (
    <section
      ref={section}
      tabIndex={-1}
      className="card pad col"
      aria-labelledby={titleId}
      style={{ maxWidth: 560, marginTop: 6, gap: 8 }}
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={(e) => {
        focused.current = e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget);
      }}
    >
      <div className="row wrap small" style={{ gap: 8 }}>
        <span className="muted">{card.supported ? t(`kind.${card.kind}`) : t("card")}</span>
        {status && <Chip tone={active ? undefined : TONE[status]}>{t(active ? "status.active" : `status.${status}`)}</Chip>}
      </div>
      <b id={titleId} style={{ overflowWrap: "anywhere" }}>
        {card.supported ? card.title : t("unsupportedTitle")}
      </b>
      {card.supported && card.body && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{card.body}</div>}
      {active && <div className="small sub">{t("activeNote")}</div>}
      {asking && ask && setup && (
        <SetupCardForm
          ask={ask}
          cardId={card.id}
          labelledBy={titleId}
          testFailed={card.supported ? card.testFailed : undefined}
          busy={busy}
          onRespond={(response) => setup.respond(card.id, response)}
          instead={
            unread ? (
              <button type="button" className="btn-p btn-sm" onClick={() => setup.check(card.id)}>
                {t("checkAgain")}
              </button>
            ) : undefined
          }
        />
      )}
      {card.supported && card.answer && (
        <div className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {t("answered", { answer: [...card.answer.picked, card.answer.text].filter(Boolean).join(", ") })}
        </div>
      )}
      {setup && open && <AnswerNote state={state} wait={wait} />}
      {setup && !open && !active && state?.phase === "problem" && state.problem === "changed" && (
        <div role="status" className="small">
          {t("closedElsewhere")}
        </div>
      )}
      {setup && <HandOverNote card={card} setup={setup} state={handOver} />}
      {open && !asking && note && <div className="small sub">{note}</div>}
      {(signIn || (open && ended && state?.phase === "problem" && (state.problem === "scope" || state.problem === "signed-out"))) && (
        <div>
          <SignInLink />
        </div>
      )}
      {href ? (
        <div>
          <a
            className={open && !asking ? "btn-p btn-sm" : "btn btn-sm"}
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
            {open && !asking ? t("continue") : t("view")}
          </a>
        </div>
      ) : (
        open && !asking && <div className="small sub">{t("noLink")}</div>
      )}
    </section>
  );
}
