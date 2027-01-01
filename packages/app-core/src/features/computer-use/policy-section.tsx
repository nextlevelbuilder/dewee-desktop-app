import {
  COMPUTER_CAPABILITIES,
  COMPUTER_PRESETS,
  COMPUTER_RISKS,
  COMPUTER_RULES_MAX,
  type ComputerCapability,
  type ComputerNewRule,
  type ComputerPolicy,
  type ComputerRisk,
  relayCodeOf,
} from "@dewee/core";
import { Button, Chip, Dialog, Skeleton } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAvailability, useGateReason, useRuntime, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { ReadRetry, useRetryInPlace } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import { useDevices } from "../sharing/use-devices";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { policyMessages } from "./policy-messages";
import {
  type CapabilityChoice,
  changeOf,
  choiceOf,
  EMPTY_DRAFT,
  MAC_APPS,
  macAppName,
  newRules,
  type PolicyDraft,
  presetOf,
  ruleCount,
} from "./policy-model";
import { usePolicy, useSavePolicy } from "./use-policy";
import "./computer-use.css";

/**
 * Settings: the workspace Computer Use policy, on the web and in the desktop app. The server
 * decides who may read and change it (the workspace owner or an admin) and enforces it; this
 * screen only shows what it says and sends what the person changes.
 */
export function ComputerPolicySection() {
  const availability = useAvailability("computer-policy");
  const reason = useGateReason("computer-policy");
  const { capabilities } = useRuntime();
  const t = useT(policyMessages);
  const certificate = useCertificateCopy();
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);

  if (availability === "live" && workspaceId && principalId) {
    // Keyed so that edits made for one workspace or person are never saved for another.
    return <PolicyCard key={`${workspaceId}:${principalId}`} workspaceId={workspaceId} principalId={principalId} />;
  }
  if (reason === "forbidden") {
    return (
      <Section>
        <p className="s13 sub cu-policy-flat">{t("forbidden")}</p>
      </Section>
    );
  }
  if (reason === "scope-required") {
    return (
      <Section>
        <p className="s13 sub cu-policy-flat">{t("signInNeeded")}</p>
        <div className="row">
          <SignInAgainLink />
        </div>
      </Section>
    );
  }
  if (reason === "unreachable") {
    return (
      <Section>
        <p className="s13 sub cu-policy-flat">{certificate.body(t("unreachable"))}</p>
        {capabilities.refresh && (
          <div className="row">
            <Button small onClick={() => capabilities.refresh?.()}>
              {t("tryAgain")}
            </Button>
          </div>
        )}
      </Section>
    );
  }
  // Still being asked, switched off, or a server without it: there is nothing to set here.
  return null;
}

function Section({ children }: { children: ReactNode }) {
  const t = useT(policyMessages);
  const id = useId();
  return (
    <section className="card pad col" style={{ gap: 12 }} aria-labelledby={id}>
      <b id={id}>{t("title")}</b>
      {children}
    </section>
  );
}

function SignInAgainLink() {
  const t = useT(policyMessages);
  const { pathname, search, hash } = useLocation();
  return (
    <Link className="btn btn-sm btn-primary" to="/login" state={{ from: `${pathname}${search}${hash}` }}>
      {t("signInAgain")}
    </Link>
  );
}

function PolicyCard({ workspaceId, principalId }: { workspaceId: string; principalId: string }) {
  const t = useT(policyMessages);
  const query = usePolicy(workspaceId, principalId);
  const read = useRetryInPlace(query);
  return (
    <Section>
      <p className="s13 sub cu-policy-flat">{t("intro")}</p>
      {query.data ? (
        <PolicyEditor policy={query.data} queryKey={query.queryKey} onCheck={() => void query.refetch()} />
      ) : read.failed ? (
        <ReadProblem error={read.error} onRetry={read.retry} busy={read.busy} />
      ) : (
        <>
          <span className="sr" role="status">
            {t("loading")}
          </span>
          <Skeleton lines={4} />
        </>
      )}
    </Section>
  );
}

function ReadProblem({ error, onRetry, busy }: { error: unknown; onRetry: () => void; busy: boolean }) {
  const t = useT(policyMessages);
  const failure = useReadFailure(error);
  const certificate = useCertificateCopy();
  const code = relayCodeOf(error);
  const why =
    code === "forbidden"
      ? "forbidden"
      : code === "scope_required"
        ? "signInNeeded"
        : failure.kind === "unreadable"
          ? "readUnreadable"
          : failure.noAnswer
            ? "readOffline"
            : "readFailed";
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="s13" role="alert">
        {why === "readOffline" || why === "readFailed" ? certificate.body(t(why)) : t(why)}
      </div>
      <div className="row wrap">
        {code === "scope_required" ? <SignInAgainLink /> : <ReadRetry error={error} onRetry={onRetry} busy={busy} className="btn btn-sm" />}
      </div>
    </div>
  );
}

type Problem = "saveForbidden" | "saveScope" | "saveGrantActive" | "saveRefused" | "saveLimited" | "saveUnknown";

function problemOf(error: unknown): Problem {
  const code = relayCodeOf(error);
  if (code === "forbidden") return "saveForbidden";
  if (code === "scope_required") return "saveScope";
  // The server takes no change while an agent can act on the person's computer. Nothing was saved.
  if (code === "computer_grant_active") return "saveGrantActive";
  if (code === "invalid_request") return "saveRefused";
  if (code === "rate_limited") return "saveLimited";
  return "saveUnknown";
}

const isCapability = (v: string): v is ComputerCapability => (COMPUTER_CAPABILITIES as readonly string[]).includes(v);
const isRisk = (v: string): v is ComputerRisk => (COMPUTER_RISKS as readonly string[]).includes(v);

/** A rule's effect and conditions, in words. */
function useRuleSentence(policy: ComputerPolicy, computers: ReadonlyMap<string, string>) {
  const t = useT(policyMessages);
  return (rule: ComputerNewRule): string => {
    const agent = policy.agents.find((a) => a.id === rule.agent_id);
    const what = [
      rule.capability && (isCapability(rule.capability) ? t(`cap_${rule.capability}`) : rule.capability),
      rule.action,
      rule.risk && (isRisk(rule.risk) ? t(`risk_${rule.risk}`) : rule.risk),
    ]
      .filter(Boolean)
      .join(" · ");
    const app = rule.resource?.startsWith("app:") ? rule.resource.slice("app:".length) : undefined;
    const computer = rule.device_id === undefined ? undefined : computers.get(rule.device_id);
    return t("ruleSentence", {
      effect: t(rule.effect === "deny" ? "sentenceDeny" : "sentenceAsk"),
      agent: !rule.agent_id ? t("agentAny") : agent ? t("agentNamed", { name: agent.name }) : t("agentGone"),
      what: what || t("whatAny"),
      where: app !== undefined ? t("inApp", { app: macAppName(app) ?? app }) : rule.resource ? t("inFolder") : "",
      computer: !rule.device_id ? "" : computer !== undefined ? t("onComputer", { name: computer }) : t("onOtherComputer"),
    });
  };
}

function PolicyEditor({ policy, queryKey, onCheck }: { policy: ComputerPolicy; queryKey: readonly unknown[]; onCheck: () => void }) {
  const t = useT(policyMessages);
  const save = useSavePolicy(queryKey);
  const [draft, setDraft] = useState<PolicyDraft>(EMPTY_DRAFT);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saved, setSaved] = useState<"saved" | "savedSame">();
  // The person's own computers, to name a rule's computer. A rule for someone else's still shows.
  const list = useDevices();
  const computers = (list.data?.devices ?? []).filter((d) => d.kind === "desktop").map((d) => ({ id: d.id, name: d.name || d.id }));
  const sentence = useRuleSentence(policy, new Map(computers.map((c) => [c.id, c.name])));
  const ids = useId();

  const change = changeOf(policy, draft);
  const added = newRules(policy, draft);
  const full = ruleCount(policy, draft) >= COMPUTER_RULES_MAX;
  const preset = presetOf(policy, draft);
  const busy = save.isPending;
  const problem = save.error && change ? problemOf(save.error) : undefined;

  const edit = (next: (draft: PolicyDraft) => PolicyDraft) => {
    setSaved(undefined);
    // An unconfirmed save stays on screen until what is saved has been checked.
    if (!save.isPending && problem !== "saveUnknown") save.reset();
    setDraft(next);
  };
  const send = () => {
    setConfirming(false);
    if (!change || busy) return;
    setSaved(undefined);
    save.mutate(change, {
      onSuccess: (next) => {
        setDraft(EMPTY_DRAFT);
        setSaved(next.changed === false ? "savedSame" : "saved");
      },
    });
  };

  return (
    <div className="col" style={{ gap: 16 }}>
      {policy.unreadable && (
        <div className="s13" role="alert">
          {t("unreadablePolicy")}
        </div>
      )}
      <fieldset className="col cu-policy-set" disabled={busy}>
        <legend className="s13">{t("presetLegend")}</legend>
        {COMPUTER_PRESETS.map((value) => (
          <label key={value} className="cu-policy-choice">
            <input
              type="radio"
              name={`${ids}preset`}
              value={value}
              checked={preset === value}
              aria-labelledby={`${ids}${value}`}
              aria-describedby={`${ids}${value}-hint`}
              onChange={() => edit((d) => ({ ...d, preset: value }))}
            />
            <span className="col" style={{ gap: 2 }}>
              <span className="s13" id={`${ids}${value}`}>
                {t(`preset_${value}`)}
              </span>
              <span className="small muted" id={`${ids}${value}-hint`}>
                {t(`presetHint_${value}`)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="cu-policy-set" disabled={busy}>
        <legend className="s13">{t("capabilitiesLegend")}</legend>
        <div className="cu-policy-grid">
          {COMPUTER_CAPABILITIES.map((capability) => {
            const choice = choiceOf(policy, draft, capability);
            // What applies now is only known for what is saved.
            const now = choice === "default" && !change?.preset && !policy.overrides[capability];
            return (
              <div key={capability} className="col" style={{ gap: 4 }}>
                <label className="field">
                  {t(`cap_${capability}`)}
                  <select
                    className="input"
                    value={choice}
                    aria-describedby={now ? `${ids}now-${capability}` : undefined}
                    onChange={(e) =>
                      edit((d) => ({ ...d, capabilities: { ...d.capabilities, [capability]: e.target.value as CapabilityChoice } }))
                    }
                  >
                    <option value="default">{t("choiceDefault")}</option>
                    {/* Writing files is high risk: the server never lets it run unasked. */}
                    {capability !== "files_write" && <option value="allow">{t("effect_allow")}</option>}
                    <option value="ask">{t("effect_ask")}</option>
                    <option value="deny">{t("effect_deny")}</option>
                  </select>
                </label>
                {now && (
                  <span id={`${ids}now-${capability}`} className="small muted">
                    {t("now", { effect: t(`effect_${policy.capabilities[capability]}`) })}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </fieldset>

      <div className="col" style={{ gap: 8 }}>
        <b className="s13" id={`${ids}rules`}>
          {t("rulesTitle")}
        </b>
        <span className="small muted">{t("rulesIntro")}</span>
        {policy.rules.length === 0 && added.length === 0 ? (
          <span className="s13 sub">{t("noRules")}</span>
        ) : (
          <ul className="cu-policy-rules" aria-labelledby={`${ids}rules`}>
            {policy.rules.map((rule) => {
              const removed = draft.removed.includes(rule.id);
              const words = sentence(rule);
              return (
                <li key={rule.id} className="row wrap s13">
                  <span className={removed ? "grow cu-policy-removed" : "grow"}>{words}</span>
                  {removed && <Chip tone="warn">{t("removedRule")}</Chip>}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || (removed && full)}
                    aria-label={t(removed ? "undoNamed" : "removeNamed", { rule: words })}
                    onClick={() =>
                      edit((d) => ({ ...d, removed: removed ? d.removed.filter((id) => id !== rule.id) : [...d.removed, rule.id] }))
                    }
                  >
                    {t(removed ? "undo" : "remove")}
                  </button>
                </li>
              );
            })}
            {added.map((rule) => {
              const words = sentence(rule);
              return (
                <li key={JSON.stringify(rule)} className="row wrap s13">
                  <span className="grow">{words}</span>
                  <Chip>{t("newRule")}</Chip>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    aria-label={t("removeNamed", { rule: words })}
                    onClick={() => edit((d) => ({ ...d, added: d.added.filter((other) => other !== rule) }))}
                  >
                    {t("remove")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {full && <span className="small muted">{t("rulesFull", { max: COMPUTER_RULES_MAX })}</span>}
        <div className="row">
          <Button small disabled={busy || full} onClick={() => setAdding(true)}>
            {t("addRule")}
          </Button>
        </div>
      </div>

      {problem && (
        <div className="col" style={{ gap: 8 }}>
          <div className="s13" role="alert">
            {t(problem)}
          </div>
          {problem === "saveScope" && (
            <div className="row">
              <SignInAgainLink />
            </div>
          )}
          {(problem === "saveUnknown" || problem === "saveRefused") && (
            <div className="row">
              <Button
                small
                onClick={() => {
                  save.reset();
                  onCheck();
                }}
              >
                {t("checkSaved")}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="s13" role="status">
        {saved ? t(saved) : ""}
      </div>
      {change && (
        <div className="row wrap" style={{ gap: 8 }}>
          {/* An unconfirmed save is checked first: sending it again could add a rule twice. */}
          <Button variant="primary" disabled={busy || problem === "saveUnknown"} onClick={() => setConfirming(true)}>
            {t(busy ? "saving" : "save")}
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              save.reset();
              setSaved(undefined);
              setDraft(EMPTY_DRAFT);
            }}
          >
            {t("discard")}
          </Button>
        </div>
      )}

      {adding && (
        <RuleDialog
          agents={policy.agents}
          computers={computers}
          onClose={() => setAdding(false)}
          onAdd={(rule) => {
            setAdding(false);
            edit((d) => ({ ...d, added: [...d.added, rule] }));
          }}
        />
      )}
      <Dialog open={confirming} onClose={() => setConfirming(false)} title={t("confirmTitle")}>
        <div className="col pad" style={{ gap: 12 }}>
          <b>{t("confirmTitle")}</b>
          <p className="s13 sub cu-policy-flat">{t("confirmBody")}</p>
          <div className="row wrap">
            <Button onClick={() => setConfirming(false)}>{t("cancel")}</Button>
            <span className="grow" />
            <Button variant="primary" onClick={send}>
              {t("confirm")}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

const OTHER_APP = "other";

/** One new exception: what Dewee should do, and for whom, where and what. */
function RuleDialog({
  agents,
  computers,
  onClose,
  onAdd,
}: {
  agents: ComputerPolicy["agents"];
  computers: { id: string; name: string }[];
  onClose: () => void;
  onAdd: (rule: ComputerNewRule) => void;
}) {
  const t = useT(policyMessages);
  const [effect, setEffect] = useState<"ask" | "deny">("deny");
  const [agent, setAgent] = useState("");
  const [computer, setComputer] = useState("");
  const [what, setWhat] = useState("");
  const [app, setApp] = useState("");
  const [appId, setAppId] = useState("");
  const [problem, setProblem] = useState<"ruleNeedsSomething" | "ruleBadApp">();
  const hintId = useId();
  // An app has no clipboard or shared folder of its own, so those never match a rule that names one,
  // and every high-risk action is one of them.
  const kinds = COMPUTER_CAPABILITIES.filter((c) => !app || c === "screen" || c === "input");
  const risks = COMPUTER_RISKS.filter((r) => !app || r !== "high");

  function add() {
    const typed = appId.trim();
    if (app === OTHER_APP && (typed === "" || /\s/.test(typed) || typed.length > 250)) return setProblem("ruleBadApp");
    const id = app === OTHER_APP ? typed : app;
    const [kind, value] = what.split(":") as [string, string | undefined];
    const rule: ComputerNewRule = {
      effect,
      ...(agent ? { agent_id: agent } : {}),
      ...(computer ? { device_id: computer } : {}),
      ...(id ? { resource: `app:${id}` } : {}),
      ...(kind === "capability" && value ? { capability: value } : {}),
      ...(kind === "risk" && value ? { risk: value } : {}),
    };
    if (Object.keys(rule).length === 1) return setProblem("ruleNeedsSomething");
    onAdd(rule);
  }

  return (
    <Dialog open onClose={onClose} title={t("ruleDialogTitle")}>
      <form
        className="col pad"
        style={{ gap: 12 }}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
        onChange={() => setProblem(undefined)}
      >
        <b>{t("ruleDialogTitle")}</b>
        <label className="field">
          {t("ruleEffect")}
          <select className="input" value={effect} onChange={(e) => setEffect(e.target.value === "ask" ? "ask" : "deny")}>
            <option value="deny">{t("ruleDeny")}</option>
            <option value="ask">{t("ruleAsk")}</option>
          </select>
        </label>
        <label className="field">
          {t("ruleAgent")}
          <select className="input" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">{t("anyAgent")}</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        {computers.length > 0 && (
          <label className="field">
            {t("ruleComputer")}
            <select className="input" value={computer} onChange={(e) => setComputer(e.target.value)}>
              <option value="">{t("anyComputer")}</option>
              {computers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          {t("ruleApp")}
          <select
            className="input"
            value={app}
            onChange={(e) => {
              setApp(e.target.value);
              if (e.target.value && /^(capability:(clipboard|files)|risk:high$)/.test(what)) setWhat("");
            }}
          >
            <option value="">{t("anyApp")}</option>
            {MAC_APPS.map(([id, name]) => (
              <option key={id} value={id}>
                {t("macApp", { name })}
              </option>
            ))}
            <option value={OTHER_APP}>{t("otherApp")}</option>
          </select>
        </label>
        {app === OTHER_APP && (
          <div className="col" style={{ gap: 4 }}>
            <label className="field">
              {t("appId")}
              <input
                className="input"
                autoComplete="off"
                spellCheck={false}
                aria-describedby={hintId}
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
              />
            </label>
            <span id={hintId} className="small muted">
              {t("appIdHint")}
            </span>
          </div>
        )}
        {app && <span className="small muted">{t("appNote")}</span>}
        <label className="field">
          {t("ruleWhat")}
          <select className="input" value={what} onChange={(e) => setWhat(e.target.value)}>
            <option value="">{t("anything")}</option>
            <optgroup label={t("groupKinds")}>
              {kinds.map((c) => (
                <option key={c} value={`capability:${c}`}>
                  {t(`cap_${c}`)}
                </option>
              ))}
            </optgroup>
            <optgroup label={t("groupRisks")}>
              {risks.map((r) => (
                <option key={r} value={`risk:${r}`}>
                  {t(`risk_${r}`)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {problem && (
          <div className="small" role="alert">
            {t(problem)}
          </div>
        )}
        <div className="row wrap">
          <Button onClick={onClose}>{t("cancel")}</Button>
          <span className="grow" />
          <Button type="submit" variant="primary">
            {t("add")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
