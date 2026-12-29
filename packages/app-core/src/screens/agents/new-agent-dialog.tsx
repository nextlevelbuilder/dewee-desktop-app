import { AGENT_BUDGET_CENTS_MAX, AGENT_DESCRIPTION_MAX, AGENT_EMOJI_MAX, AGENT_NAME_MAX, type AgentCreateBody } from "@dewee/core";
import { Button, Dialog } from "@dewee/ui";
import { type FormEvent, useId, useState } from "react";
import { type ChangeProblem, useAgentChanges } from "../../features/agents/admin";
import { useRuntime, useT } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { adminMessages } from "./admin-messages";
import { ProblemNote } from "./admin-shared";

/** The monthly budget in cents; undefined when left empty, null when it is not an amount. */
function cents(value: string): number | null | undefined {
  if (!value.trim()) return undefined;
  const n = Math.round(Number(value) * 100);
  return Number.isInteger(n) && n >= 0 && n <= AGENT_BUDGET_CENTS_MAX ? n : null;
}

export function NewAgentDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(adminMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("newTitle")}>
      {open && <NewAgentForm onClose={onClose} />}
    </Dialog>
  );
}

type Step =
  | { at: "form" }
  | { at: "checking" }
  | { at: "review"; body: AgentCreateBody; model: string }
  | { at: "sent"; note: "pendingNote" | "done_create" | "problem_unknown" };

function NewAgentForm({ onClose }: { onClose: () => void }) {
  const t = useT(adminMessages);
  const { transport } = useRuntime();
  const { owner, send } = useAgentChanges();
  const id = useId();
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("");
  const [description, setDescription] = useState("");
  const [budget, setBudget] = useState("");
  const [step, setStep] = useState<Step>({ at: "form" });
  const [problem, setProblem] = useState<ChangeProblem>();
  const [sending, setSending] = useState(false);
  const amount = cents(budget);

  const review = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || amount === null) return;
    const body: AgentCreateBody = {
      name: name.trim(),
      ...(emoji.trim() ? { emoji: emoji.trim() } : {}),
      ...(description.trim() ? { agent_description: description.trim() } : {}),
      ...(amount === undefined ? {} : { budget_monthly_cents: amount }),
    };
    setProblem(undefined);
    setStep({ at: "checking" });
    try {
      // A preview: the server checks the fields and changes nothing.
      const raw = await transport.request<{ params?: { model?: unknown } }>("agents.create", {
        body: { ...body, validate_only: true },
        idempotencyKey: globalThis.crypto.randomUUID(),
      });
      const model = typeof raw?.params?.model === "string" ? raw.params.model : "";
      setStep({ at: "review", body, model });
    } catch (error) {
      const failed = classifyEffect(error, transport.state());
      setProblem(failed.held ? "held" : failed.kind === "denied" ? "forbidden" : failed.kind === "invalid" ? "invalid" : "unknown");
      setStep({ at: "form" });
    }
  };

  const confirm = async (body: AgentCreateBody) => {
    setSending(true);
    setProblem(undefined);
    const result = await send({ kind: "create", key: globalThis.crypto.randomUUID(), name: body.name, body });
    setSending(false);
    if (!result) return;
    if (result.kind === "pending") setStep({ at: "sent", note: "pendingNote" });
    else if (result.kind === "done") setStep({ at: "sent", note: "done_create" });
    else if (result.problem === "unknown") setStep({ at: "sent", note: "problem_unknown" });
    else setProblem(result.problem);
  };

  if (step.at === "sent")
    return (
      <div className="col" style={{ gap: 12, padding: 20 }}>
        <p role="status">{t(step.note)}</p>
        <div className="row">
          <Button variant="primary" onClick={onClose}>
            {t("close")}
          </Button>
        </div>
      </div>
    );

  if (step.at === "review")
    return (
      <div className="col" style={{ gap: 12, padding: 20 }}>
        <p>{t("reviewCreate")}</p>
        <dl className="col s13" style={{ gap: 6, margin: 0 }}>
          <dt className="sub">{t("name")}</dt>
          <dd style={{ margin: 0 }}>
            {step.body.emoji} {step.body.name}
          </dd>
          {step.body.agent_description && (
            <>
              <dt className="sub">{t("description")}</dt>
              <dd style={{ margin: 0, whiteSpace: "pre-wrap" }}>{step.body.agent_description}</dd>
            </>
          )}
          {step.body.budget_monthly_cents !== undefined && (
            <>
              <dt className="sub">{t("budget")}</dt>
              <dd style={{ margin: 0 }}>{step.body.budget_monthly_cents / 100}</dd>
            </>
          )}
          {step.model && (
            <>
              <dt className="sub">{t("reviewModel")}</dt>
              <dd style={{ margin: 0 }}>{step.model}</dd>
            </>
          )}
        </dl>
        {problem && <ProblemNote problem={problem} />}
        <div className="row wrap" style={{ gap: 8 }}>
          <Button variant="primary" disabled={sending || !owner} onClick={() => void confirm(step.body)}>
            {sending ? t("sending") : t("sendApproval")}
          </Button>
          <Button disabled={sending} onClick={() => setStep({ at: "form" })}>
            {t("back")}
          </Button>
        </div>
      </div>
    );

  return (
    <form className="col" style={{ gap: 12, padding: 20 }} onSubmit={(e) => void review(e)}>
      <label className="field" htmlFor={`${id}-name`}>
        {t("name")}
      </label>
      <input
        id={`${id}-name`}
        className="input"
        required
        maxLength={AGENT_NAME_MAX}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <label className="field" htmlFor={`${id}-emoji`}>
        {t("emoji")}
      </label>
      <input id={`${id}-emoji`} className="input" maxLength={AGENT_EMOJI_MAX} value={emoji} onChange={(e) => setEmoji(e.target.value)} />
      <label className="field" htmlFor={`${id}-about`}>
        {t("description")}
      </label>
      <textarea
        id={`${id}-about`}
        className="input"
        rows={3}
        maxLength={AGENT_DESCRIPTION_MAX}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <label className="field" htmlFor={`${id}-budget`}>
        {t("budget")}
      </label>
      <input
        id={`${id}-budget`}
        className="input"
        inputMode="decimal"
        aria-invalid={amount === null}
        aria-describedby={amount === null ? `${id}-budget-error` : undefined}
        value={budget}
        onChange={(e) => setBudget(e.target.value)}
      />
      {amount === null && (
        <span id={`${id}-budget-error`} className="small" role="alert">
          {t("budgetInvalid")}
        </span>
      )}
      <span className="small muted">{t("modelNote")}</span>
      {problem && <ProblemNote problem={problem} />}
      <div className="row">
        <button type="submit" className="btn-p" disabled={step.at === "checking" || !name.trim() || amount === null}>
          {step.at === "checking" ? t("reviewing") : t("review")}
        </button>
      </div>
    </form>
  );
}
