import { CHOICE_CASE_ACTION_KIND, formatDateTime, INTERACTION_RESPONSE_MAX, INTERACTIONS_LIMIT, MORE_FACTS_LABEL } from "@dewee/core";
import { Button, Chip, Dialog, Icon, Skeleton } from "@dewee/ui";
import { onlineManager } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Link } from "react-router";
import { useIsPast } from "../../features/work/clock";
import {
  type CaseDecision,
  useInteractionCase,
  type useInteractionCases,
  useLastResolve,
  usePendingResolves,
  useResolveCase,
} from "../../features/work/hooks";
import { type CaseOutcome, hasWithheldFact, type InteractionCase } from "../../features/work/interactions";
import { GuardedButton, LoadError, TechDetails } from "../../features/work/parts";
import { useAvailability, useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction, useRetryInPlace } from "../../shared/retry-action";
import { caseMessages } from "./case-messages";

type T = (key: keyof typeof caseMessages.en, vars?: Record<string, string | number>) => string;

const STATES = [
  "pending",
  "approved",
  "executing",
  "completed",
  "failed",
  "denied",
  "responded",
  "expired",
  "cancelled",
  "revoked",
] as const;
type KnownState = (typeof STATES)[number];
const stateLabel = (t: T, state: string) =>
  t((STATES as readonly string[]).includes(state) ? `state.${state as KnownState}` : "state.unknown");

const RISKS = ["low", "medium", "high", "critical"] as const;
type Risk = (typeof RISKS)[number];
const isRisk = (v: string): v is Risk => (RISKS as readonly string[]).includes(v);

/**
 * The questions and approvals agents asked this person (interaction cases), under Needs me. Only
 * the server's cases are listed: a list that failed or was refused says so, and nothing is
 * invented while it loads.
 */
export function CaseSection({
  cases,
  items,
  onOpen,
}: {
  cases: ReturnType<typeof useInteractionCases>;
  /** The listed cases this person can decide now (`useActionableCases`). */
  items: readonly InteractionCase[];
  onOpen: (c: InteractionCase) => void;
}) {
  const t = useT(caseMessages);
  const locale = useLocale();
  const shown = useRetryInPlace(cases);
  return (
    <section aria-labelledby="inbox-cases-title" className="col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8, alignItems: "baseline" }}>
        <h2 id="inbox-cases-title" className="h3" style={{ margin: 0 }}>
          {t("title")}
        </h2>
        {cases.isSuccess && items.length > 0 && <span className="small muted">{t("count", { n: items.length })}</span>}
      </div>
      {shown.failed ? (
        <LoadError error={shown.error} onRetry={shown.retry} busy={shown.busy} />
      ) : cases.isPending ? (
        <div role="status" aria-label={t("loading")}>
          <Skeleton lines={2} />
        </div>
      ) : items.length === 0 ? (
        <p className="s13 muted" style={{ margin: 0 }}>
          {t("empty")}
        </p>
      ) : (
        <ul className="col" style={{ gap: 8, listStyle: "none", margin: 0, padding: 0 }}>
          {items.map((c) => (
            <li key={c.id} className="card pad row wrap" style={{ gap: 10, alignItems: "center" }}>
              <Chip tone={c.kind === "approval" ? "warn" : undefined}>{t(`kind.${c.kind}`)}</Chip>
              <div className="col grow" style={{ gap: 2, minWidth: 0 }}>
                <span className="small muted">{t("asks", { agent: c.agentName || t("agentUnnamed") })}</span>
                <b className="s13" style={{ overflowWrap: "anywhere" }}>
                  {c.actionSummary}
                </b>
                {c.deadline && <span className="small muted">{t("due", { time: formatDateTime(c.deadline, locale) })}</span>}
              </div>
              <Button onClick={() => onOpen(c)} aria-label={`${t("open")}: ${c.actionSummary}`}>
                {t("open")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {cases.more && (
        <p className="small muted" style={{ margin: 0 }}>
          {t("capped", { n: INTERACTIONS_LIMIT })}
        </p>
      )}
    </section>
  );
}

/**
 * The trusted detail of one case: the exact action and its facts, a named confirmation, then the
 * server's answer. Nothing is shown as decided until Dewee confirms it; a refusal shows the case
 * as the server returned it and the one next step; an unknown outcome is checked by reading the
 * case again, never by sending again. The answer typed to a question lives in this dialog only.
 */
export function CaseDialog({ opened, onClose }: { opened: InteractionCase | null; onClose: () => void }) {
  const t = useT(caseMessages);
  return (
    <Dialog open={opened !== null} onClose={onClose} title={t("dialogTitle")}>
      {opened && <CaseFlow key={opened.id} opened={opened} onClose={onClose} />}
    </Dialog>
  );
}

type Step = "review" | "approve" | "deny" | "respond";

/** Why an opened case can no longer be decided, as its detail read answered. */
type ReadBlock = "gone" | "refused.access" | "openNotMember";

/**
 * The case is gone (not found, or of a kind this app does not show) or not this person's to see
 * (403, or no longer a member), as its detail read answered; null while that read has not said so.
 * An answer this app cannot read is `UnreadableCase`. Any other failure leaves the opened case
 * shown, and the server still checks the decision.
 */
function useReadBlock(detail: ReturnType<typeof useInteractionCase>): ReadBlock | null {
  const failure = useReadFailure(detail.error);
  if (detail.isSuccess) return detail.data === null ? "gone" : null;
  if (!detail.isError) return null;
  switch (failure.kind) {
    case "not-found":
      return "gone";
    case "denied":
      return "refused.access";
    case "not-member":
      return "openNotMember";
    default:
      return null;
  }
}

/** The case's detail was not read: no decision is offered on it, only another read. */
function UnreadableCase({ read, onClose }: { read: ReturnType<typeof useRetryInPlace>; onClose: () => void }) {
  const t = useT(caseMessages);
  const failure = useReadFailure(read.error);
  return (
    <LoadError
      error={read.error}
      onRetry={read.retry}
      next={
        <div className="row wrap">
          <RetryAction failure={failure} error={read.error} onRetry={read.retry} busy={read.busy} />
          <Button onClick={onClose}>{t("close")}</Button>
        </div>
      }
    />
  );
}

function CaseFlow({ opened, onClose }: { opened: InteractionCase; onClose: () => void }) {
  const t = useT(caseMessages);
  const locale = useLocale();
  // What the person reviews, and the action hash a decision sends, is this snapshot. It follows
  // the server only when they review again, so a changed action is shown before they decide on it.
  const [kase, setKase] = useState(opened);
  const detail = useInteractionCase(kase.id, true);
  const blocked = useReadBlock(detail);
  const read = useRetryInPlace(detail);
  const unreadable = useReadFailure(read.error).kind === "unreadable" && read.failed;
  const [step, setStep] = useState<Step>("review");
  const [answer, setAnswer] = useState("");
  const answerId = useId();
  const choiceHintId = useId();
  const answerHintId = useId();
  const approveHintId = useId();
  const resolve = useResolveCase();
  const pending = usePendingResolves();
  const busy = resolve.isPending || pending.has(kase.id);
  const last = useLastResolve(kase.id);
  const [dismissedAt, setDismissedAt] = useState(-1);
  const settled = last && last.at > dismissedAt ? last : undefined;
  // A refused decision shows the case as Dewee returned it with the refusal. A new decision still
  // follows `kase`, which takes that case only when the person reviews it again.
  const shown = (settled?.outcome.kind === "conflict" ? settled.outcome.case : null) ?? kase;
  const pastLocally = useIsPast(kase.deadline);
  const now = detail.data ?? null;
  // The server's current word on the state, once read; the opened snapshot until then.
  const state = now?.state ?? kase.state;
  const expired = state === "expired" || (state === "pending" && pastLocally);
  const agent = shown.agentName || t("agentUnnamed");
  const sending = useRef(false);

  // Only the detail read carries a choice's options; they are answered as their ids.
  const choice = kase.actionKind === CHOICE_CASE_ACTION_KIND ? (now?.choice ?? null) : null;
  const picked = choice ? choice.options.filter((o) => answer.split(",").includes(o.id)) : [];
  const pick = (id: string, on: boolean) => {
    if (!choice) return;
    const ids = choice.options.map((o) => o.id).filter((o) => (o === id ? on : choice.multi && picked.some((p) => p.id === o)));
    setAnswer(ids.join(","));
  };
  /** What an answer says, in the options' own words where they are known. */
  const said = (response: string) => {
    const labels = response.split(",").map((id) => choice?.options.find((o) => o.id === id)?.label);
    return labels.every(Boolean) && labels.length > 0 ? labels.join(", ") : response;
  };
  const trimmed = answer.trim();
  // The link leaves this dialog, where a typed answer lives, so it is offered only while there is
  // no answer to lose and no decision on its way, and the case itself can be read.
  const traceOn = useAvailability("audit") === "live";
  const traceId = traceOn && !busy && !blocked && !unreadable && trimmed === "" ? shown.traceId : "";
  const answerBlock =
    trimmed === ""
      ? t("answerRequired")
      : [...trimmed].length > INTERACTION_RESPONSE_MAX
        ? t("answerTooLong", { max: INTERACTION_RESPONSE_MAX })
        : null;
  const approveBlock = hasWithheldFact(kase) ? t("approveOffWithheld") : expired ? t("approveOffExpired") : null;

  const send = (d: CaseDecision) => {
    if (sending.current || busy) return;
    if (d.decision === "approve" && approveBlock !== null) return;
    sending.current = true;
    resolve.mutate(d);
  };
  /** Back to reviewing the case as the server now shows it, for a new decision under a new key. */
  const reviewAgain = (from?: InteractionCase | null) => {
    if (settled) setDismissedAt(settled.at);
    const latest = from ?? now;
    if (latest) setKase(latest);
    sending.current = false;
    resolve.reset();
    setStep("review");
  };

  return (
    <div className="col drum-corner" style={{ gap: 14, padding: 20 }}>
      <div className="row" style={{ gap: 8 }}>
        <Button variant="ghost" small onClick={onClose} aria-label={t("close")}>
          <Icon name="close" size={16} />
        </Button>
        <Icon name="shield" size={18} />
        <span className="eyebrow grow">{t(`kind.${shown.kind}`)}</span>
        {shown.deadline && (
          <Chip tone={expired ? "bad" : "warn"}>
            {expired ? t("expiredChip") : t("due", { time: formatDateTime(shown.deadline, locale) })}
          </Chip>
        )}
      </div>
      <div className="small sub">{t("authority")}</div>
      <span className="small muted">{t("asks", { agent })}</span>
      <h2 className="h2" style={{ margin: 0, overflowWrap: "anywhere" }}>
        {shown.actionSummary}
      </h2>
      {shown.risk && isRisk(shown.risk) && (
        <div className="row s13" style={{ gap: 10 }}>
          <span className="muted">{t("risk")}</span>
          <span>{t(`risk.${shown.risk}`)}</span>
        </div>
      )}
      {shown.actionFacts.length > 0 && (
        <div className="col" style={{ gap: 6 }}>
          <span className="small muted">{t("facts")}</span>
          <dl className="col s13" style={{ gap: 6, margin: 0 }}>
            {shown.actionFacts.map((f, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: facts are shown in the server's order and may repeat a label
              <div key={i} className="col" style={{ gap: 2 }}>
                {f.label !== MORE_FACTS_LABEL && <dt className="muted">{f.label}</dt>}
                <dd style={{ margin: 0 }}>
                  {f.withheld ? (
                    <span className="sub">{t(f.label === MORE_FACTS_LABEL ? "moreFacts" : "withheld", { size: f.value })}</span>
                  ) : (
                    <pre className="mono card pad" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                      {f.value}
                    </pre>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {traceId && (
        <Link className="s13" to={`/audit/${traceId}`} style={{ alignSelf: "flex-start" }}>
          {t("openTrace")}
        </Link>
      )}
      <TechDetails rows={[{ label: "Case", value: shown.code || shown.id }]} />

      {busy ? (
        <div role="status" className="col" style={{ gap: 6 }} aria-busy="true">
          <Chip tone="warn">{t("pending")}</Chip>
          <span className="small muted">{t("pendingHint")}</span>
        </div>
      ) : settled ? (
        <CaseOutcomeView
          outcome={settled.outcome}
          decision={settled.variables}
          detail={detail}
          blocked={blocked}
          said={said}
          onClose={onClose}
          onReviewAgain={reviewAgain}
        />
      ) : blocked ? (
        <section role="status" aria-live="polite" className="card pad col">
          <p className="s13" style={{ margin: 0 }}>
            {t(blocked)}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : unreadable ? (
        <UnreadableCase read={read} onClose={onClose} />
      ) : state !== "pending" ? (
        <section role="status" className="card pad col" aria-label={stateLabel(t, state)}>
          <p className="s13" style={{ margin: 0 }}>
            {expired ? t("expiredNote") : t("nowState", { state: stateLabel(t, state) })}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : !kase.canDecide ? (
        <section role="status" className="card pad col" aria-label={t("readOnlyTitle")}>
          <b>{t("readOnlyTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("readOnlyBody")}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : expired ? (
        <section role="status" className="card pad col" aria-label={t("expiredChip")}>
          <p className="s13" style={{ margin: 0 }}>
            {t("expiredNote")}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : kase.actionKind === CHOICE_CASE_ACTION_KIND && detail.isPending && !detail.isError ? (
        <div role="status" aria-label={t("choiceLoading")}>
          <Skeleton lines={3} />
        </div>
      ) : choice && step === "review" ? (
        <div className="col" style={{ gap: 8 }}>
          <fieldset className="col" style={{ gap: 8, border: 0, margin: 0, padding: 0 }} aria-describedby={choiceHintId}>
            <legend className="s13">
              <b>{choice.title || shown.actionSummary}</b>
            </legend>
            {choice.body && (
              <p className="s13 sub" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {choice.body}
              </p>
            )}
            <span id={choiceHintId} className="small muted">
              {t(choice.multi ? "choicePickMany" : "choicePickOne")}
            </span>
            {choice.options.map((o) => (
              <label key={o.id} className="row card pad s13" style={{ gap: 10, alignItems: "flex-start" }}>
                <input
                  type={choice.multi ? "checkbox" : "radio"}
                  name={answerId}
                  value={o.id}
                  checked={picked.some((p) => p.id === o.id)}
                  onChange={(e) => pick(o.id, e.target.checked)}
                />
                <span className="col" style={{ gap: 2, minWidth: 0, overflowWrap: "anywhere" }}>
                  <span>{o.label}</span>
                  {o.description && <span className="small muted">{o.description}</span>}
                </span>
              </label>
            ))}
          </fieldset>
          <div className="row wrap">
            <Button onClick={onClose}>{t("cancel")}</Button>
            <span className="grow" />
            <GuardedButton
              variant="primary"
              blocked={picked.length === 0 || trimmed.length > INTERACTION_RESPONSE_MAX}
              describedBy={choiceHintId}
              onClick={() => setStep("respond")}
            >
              {t("sendAnswer")}
            </GuardedButton>
          </div>
          {trimmed.length > INTERACTION_RESPONSE_MAX && <span className="small muted">{t("choiceTooLong")}</span>}
        </div>
      ) : kase.actionKind === CHOICE_CASE_ACTION_KIND && !choice && read.failed ? (
        // The options were not read at all: say so and read again, rather than that they cannot be shown.
        <UnreadableCase read={read} onClose={onClose} />
      ) : kase.actionKind === CHOICE_CASE_ACTION_KIND && !choice ? (
        <section role="status" className="card pad col" aria-label={t("choiceTitle")}>
          <b>{t("choiceTitle")}</b>
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("choiceBody")}
          </p>
          <div className="row wrap">
            <Button onClick={onClose}>{t("close")}</Button>
          </div>
        </section>
      ) : step === "review" && kase.kind === "consultation" ? (
        <div className="col" style={{ gap: 6 }}>
          <label className="field" htmlFor={answerId}>
            {t("answer")}
            <textarea
              id={answerId}
              className="input"
              rows={4}
              required
              maxLength={INTERACTION_RESPONSE_MAX}
              placeholder={t("answerPlaceholder")}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </label>
          <div className="row wrap">
            <Button onClick={onClose}>{t("cancel")}</Button>
            <span className="grow" />
            <GuardedButton variant="primary" blocked={answerBlock !== null} describedBy={answerHintId} onClick={() => setStep("respond")}>
              {t("sendAnswer")}
            </GuardedButton>
          </div>
          {answerBlock && (
            <span id={answerHintId} className="small muted">
              {answerBlock}
            </span>
          )}
        </div>
      ) : step === "review" ? (
        <div className="col" style={{ gap: 6 }}>
          <div className="row wrap">
            <Button onClick={onClose}>{t("cancel")}</Button>
            <span className="grow" />
            <Button variant="danger" onClick={() => setStep("deny")}>
              {t("deny")}
            </Button>
            <GuardedButton variant="primary" blocked={approveBlock !== null} describedBy={approveHintId} onClick={() => setStep("approve")}>
              {t("approve")}
            </GuardedButton>
          </div>
          {approveBlock && (
            <span id={approveHintId} className="small muted">
              {approveBlock}
            </span>
          )}
        </div>
      ) : (
        <Confirm
          step={step}
          agent={agent}
          chosen={choice && step === "respond" ? said(trimmed) : ""}
          onBack={() => setStep("review")}
          onConfirm={() =>
            send(
              step === "respond"
                ? { caseId: kase.id, decision: "respond", actionHash: kase.actionHash, response: trimmed }
                : { caseId: kase.id, decision: step === "approve" ? "approve" : "deny", actionHash: kase.actionHash },
            )
          }
        />
      )}
    </div>
  );
}

function Confirm({
  step,
  agent,
  chosen,
  onBack,
  onConfirm,
}: {
  step: Exclude<Step, "review">;
  agent: string;
  /** The picked options of a choice, in their own words. */
  chosen: string;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const t = useT(caseMessages);
  const [title, body, button] =
    step === "approve"
      ? (["confirmApproveTitle", "confirmApproveBody", "confirmApproveBtn"] as const)
      : step === "deny"
        ? (["confirmDenyTitle", "confirmDenyBody", "confirmDenyBtn"] as const)
        : (["confirmAnswerTitle", "confirmAnswerBody", "confirmAnswerBtn"] as const);
  return (
    <section className="card pad col" aria-label={t(title)}>
      <b>{t(title)}</b>
      <p className="s13 sub" style={{ margin: 0 }}>
        {t(body, { agent })}
      </p>
      {chosen && (
        <p className="s13" style={{ margin: 0, overflowWrap: "anywhere" }}>
          {chosen}
        </p>
      )}
      <div className="row wrap">
        <Button onClick={onBack}>{t("back")}</Button>
        <Button variant={step === "deny" ? "danger" : "primary"} onClick={onConfirm}>
          {t(button)}
        </Button>
      </div>
    </section>
  );
}

/** The server's answer to one decision, with the one next step it allows. */
function CaseOutcomeView({
  outcome,
  decision,
  detail,
  blocked,
  said,
  onClose,
  onReviewAgain,
}: {
  outcome: CaseOutcome;
  decision: CaseDecision;
  detail: ReturnType<typeof useInteractionCase>;
  blocked: ReadBlock | null;
  said: (response: string) => string;
  onClose: () => void;
  onReviewAgain: (from?: InteractionCase | null) => void;
}) {
  const t = useT(caseMessages);
  const close = <Button onClick={onClose}>{t("close")}</Button>;
  const box = (tone: "ok" | "bad" | "warn", body: string, action = close, extra?: string) => (
    <section role="status" className="card pad col" aria-live="polite">
      <p className="s13" style={{ margin: 0 }}>
        <Chip tone={tone}>{body}</Chip>
      </p>
      {extra && (
        <p className="s13 sub" style={{ margin: 0 }}>
          {extra}
        </p>
      )}
      <div className="row wrap">{action}</div>
    </section>
  );
  switch (outcome.kind) {
    case "confirmed":
      return box(
        "ok",
        t(`done.${decision.decision}`),
        close,
        decision.decision === "respond" ? `${t("yourAnswer")}: ${said(decision.response ?? "")}` : undefined,
      );
    case "conflict": {
      const changed = outcome.reason === "changed";
      const current = outcome.case;
      const action = changed ? (
        <>
          <Button variant="primary" onClick={() => onReviewAgain(current?.state === "pending" ? current : null)}>
            {t("reviewAgain")}
          </Button>
          {close}
        </>
      ) : (
        close
      );
      return box(
        "bad",
        t(`conflict.${outcome.reason ?? "other"}`),
        action,
        current ? t("nowState", { state: stateLabel(t, current.state) }) : undefined,
      );
    }
    case "refused":
      return box("bad", t(`refused.${outcome.reason}`));
    case "stale":
      return box("bad", t("gone"));
    case "signed-out":
      return box("bad", t("signedOut"));
    case "not-sent":
      return box("bad", t("notSent"));
    case "paused":
      return box(
        "warn",
        t("paused"),
        <>
          <Button variant="primary" onClick={() => onReviewAgain()}>
            {t("decideAgain")}
          </Button>
          {close}
        </>,
      );
    default:
      return <UnknownOutcome detail={detail} blocked={blocked} onClose={onClose} onReviewAgain={onReviewAgain} />;
  }
}

/**
 * No reliable answer came back: the case is read again (the decision is never sent again), and
 * what the server now shows decides the next step.
 */
function UnknownOutcome({
  detail,
  blocked,
  onClose,
  onReviewAgain,
}: {
  detail: ReturnType<typeof useInteractionCase>;
  blocked: ReadBlock | null;
  onClose: () => void;
  onReviewAgain: (from?: InteractionCase | null) => void;
}) {
  const t = useT(caseMessages);
  const close = <Button onClick={onClose}>{t("close")}</Button>;
  if (detail.fetchStatus !== "idle" || detail.isPending) {
    const offline = detail.fetchStatus === "paused" || !onlineManager.isOnline();
    return (
      <section role="status" aria-live="polite" className="card pad col">
        <p className="s13" style={{ margin: 0 }}>
          {t(offline ? "unknownOffline" : "unknownChecking")}
        </p>
        <div className="row wrap">{close}</div>
      </section>
    );
  }
  if (blocked) {
    return (
      <section role="status" aria-live="polite" className="card pad col">
        <p className="s13" style={{ margin: 0 }}>
          {t(blocked)}
        </p>
        <div className="row wrap">{close}</div>
      </section>
    );
  }
  if (detail.isError) {
    return (
      <section role="status" aria-live="polite" className="card pad col">
        <p className="s13" style={{ margin: 0 }}>
          {t("unknownCheckFailed")}
        </p>
        <div className="row wrap">
          <Button variant="primary" onClick={() => void detail.refetch()}>
            {t("checkAgain")}
          </Button>
          {close}
        </div>
      </section>
    );
  }
  const now = detail.data;
  if (!now) {
    return (
      <section role="status" aria-live="polite" className="card pad col">
        <p className="s13" style={{ margin: 0 }}>
          {t("gone")}
        </p>
        <div className="row wrap">{close}</div>
      </section>
    );
  }
  if (now.state === "pending") {
    return (
      <section role="status" aria-live="polite" className="card pad col">
        <p className="s13" style={{ margin: 0 }}>
          {t("unknownStillPending")}
        </p>
        <div className="row wrap">
          <Button variant="primary" onClick={() => onReviewAgain(now)}>
            {t("decideAgain")}
          </Button>
          {close}
        </div>
      </section>
    );
  }
  return (
    <section role="status" aria-live="polite" className="card pad col">
      <p className="s13" style={{ margin: 0 }}>
        {t("unknownDecided", { state: stateLabel(t, now.state) })}
      </p>
      <div className="row wrap">{close}</div>
    </section>
  );
}
