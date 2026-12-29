import { formatNumber } from "@dewee/core";
import { Chip, Skeleton } from "@dewee/ui";
import { Fragment, type ReactNode, useState } from "react";
import { useQuotaUsage } from "../../features/agents/hooks";
import { formatMoney } from "../../features/agents/model";
import { ActionsOff, NotReported, OffButton } from "../../features/agents/ui";
import type { CapPolicy, CapScope } from "../../features/agents/usage-model";
import { useAvailability, useGateReason, useLocale, useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import { CapDialog, type CapEdit } from "./cap-editor";
import { usageMessages } from "./messages";
import { formatUtcTime } from "./spend-chart";

/** The run origins the server names today, by their label; any other is shown as sent. */
const ORIGIN_LABELS: ReadonlyMap<string, "originInteractive" | "originProactive" | "originCron" | "originWorkflow" | "originEvent"> =
  new Map([
    ["interactive", "originInteractive"],
    ["proactive", "originProactive"],
    ["cron", "originCron"],
    ["workflow", "originWorkflow"],
    ["event", "originEvent"],
  ]);

const WINDOW_LABELS: ReadonlyMap<string, "windowHour" | "windowDay" | "windowWeek" | "windowMonth"> = new Map([
  ["hour", "windowHour"],
  ["day", "windowDay"],
  ["week", "windowWeek"],
  ["month", "windowMonth"],
]);

/** Text the server named, less control and direction characters, which could hide or reorder the text around it. */
const shownText = (v: string) => v.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();

/**
 * Whether the server reports this cap at 100%: it is on and the window's reported use has met a
 * limit. A comparison only: nothing is subtracted, and what is held for runs in progress does not
 * count. A limit of 0 has its own wording (`zeroListedCap`).
 */
function isReached(c: CapPolicy): boolean {
  const met = (used: number | undefined, limit: number | undefined) =>
    used !== undefined && limit !== undefined && limit > 0 && used >= limit;
  return c.enabled && (met(c.use?.usedCost, c.costLimit) || met(c.use?.usedTokens, c.tokenLimit));
}

/**
 * Above the figures, when a listed cap is at 100%: what stops, that people keep chatting and
 * what lifts it. A cap scoped to an agent, provider, model or run origin stops only the runs it
 * covers. Says nothing when the server only notifies at the limit, or when the caps were not read
 * (a member's refusal is answered in the limits card).
 */
export function CapReachedNotice() {
  const t = useT(usageMessages);
  const editable = useAvailability("spend-caps") === "live";
  const q = useQuotaUsage().data;
  const reached = q?.atLimit === "notify" ? [] : (q?.caps?.filter(isReached) ?? []);
  if (!reached.length) return null;
  const everyAgent = reached.some((c) => c.scope.length === 0 && c.origin === undefined);
  return (
    <div className="card pad col" role="status" style={{ gap: 4, borderColor: "var(--danger)" }}>
      <b className="s13">{t(everyAgent ? "pausedAll" : "pausedSome")}</b>
      <span className="small">{t("pausedChat")}</span>
      <span className="small muted">{t(editable ? "pausedLiftHere" : "pausedLift")}</span>
    </div>
  );
}

/**
 * Every cap the server lists (with `onEdit`, each can be changed or deleted): its window, what it applies to, its limit and the
 * current window's use as reported. Nothing is added up or derived: used and held for runs in
 * progress are shown apart, with when the window ends as sent, and a cap without a reported
 * window says so.
 */
/** The server keeps this cap from an agent's monthly budget and refuses a change to it here. */
const AGENT_BUDGET = "agent_budget_monthly_cents";

function CapList({
  caps,
  originLabel,
  onEdit,
}: {
  caps: CapPolicy[];
  originLabel: (origin: string | null) => string;
  onEdit?: (edit: CapEdit) => void;
}) {
  const t = useT(usageMessages);
  const locale = useLocale();
  const usd = (n: number) => formatMoney(n, "USD", locale);
  const tokens = (n: number) => t("capTokens", { n: formatNumber(n, locale) });
  const scopeLabel = (s: CapScope) =>
    s.kind === "agent"
      ? t("scopeAgent")
      : s.kind === "provider"
        ? t("scopeProvider")
        : t(s.kind === "model" ? "scopeModel" : "scopeProviderType", { name: shownText(s.name) });
  const label = (c: CapPolicy) => {
    const known = WINDOW_LABELS.get(c.window);
    const parts = [known ? t(known) : t("windowOther", { window: shownText(c.window) })];
    parts.push(c.scope.length ? c.scope.map(scopeLabel).join(", ") : t("scopeWorkspace"));
    if (c.origin !== undefined) parts.push(originLabel(c.origin));
    return parts.join(" · ");
  };
  // A $0 workspace or origin cap for the month is explained in its own row above the list.
  const explainZero = (c: CapPolicy) => c.enabled && c.costLimit === 0 && !(c.window === "month" && c.scope.length === 0);
  const limit = (c: CapPolicy) =>
    [c.costLimit !== undefined && usd(c.costLimit), c.tokenLimit !== undefined && tokens(c.tokenLimit)].filter(Boolean).join(" · ");
  const use = (c: CapPolicy) => {
    if (!c.use) return t("capUseNotReported");
    const used = [c.use.usedCost !== undefined && usd(c.use.usedCost), c.use.usedTokens !== undefined && tokens(c.use.usedTokens)].filter(
      Boolean,
    );
    const held = [c.use.heldCost ? usd(c.use.heldCost) : false, c.use.heldTokens ? tokens(c.use.heldTokens) : false].filter(Boolean);
    const lines = [used.length ? t("capUsed", { used: used.join(" · ") }) : t("capUseNotReported")];
    if (held.length) lines.push(t("capHeld", { held: held.join(" · ") }));
    // When the current window closes (exclusive), as the server sent it: the use above is this window's.
    const ends = c.use.windowEnd ? formatUtcTime(c.use.windowEnd, locale) : undefined;
    if (ends) lines.push(t("capResets", { time: ends }));
    return lines.join(" ");
  };
  return (
    <div className="col" style={{ gap: 6, flexBasis: "100%" }}>
      <b className="s13">{t("capsAll")}</b>
      {caps.length === 0 ? (
        <span className="small muted">{t("capsNone")}</span>
      ) : (
        <ul className="col" style={{ gap: 6, listStyle: "none", margin: 0, padding: 0 }}>
          {caps.map((c, i) => (
            // The server gives no stable key the screen may show; the order is the server's.
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no other identity on screen
            <li key={i} className="col" style={{ gap: 2 }}>
              <div className="row wrap s13" style={{ gap: 6 }}>
                <span className="grow">{label(c)}</span>
                {!c.enabled && <Chip>{t("capOff")}</Chip>}
                {isReached(c) && <Chip tone="bad">{t("capRowReached")}</Chip>}
                <span className="mono">{limit(c)}</span>
              </div>
              <span className="small muted">{use(c)}</span>
              {explainZero(c) && <span className="small muted">{t("zeroListedCap")}</span>}
              {onEdit && c.id && c.source === AGENT_BUDGET && <span className="small muted">{t("capAgentBudget")}</span>}
              {onEdit && c.id && c.source !== AGENT_BUDGET && (
                <div className="row wrap" style={{ gap: 8 }}>
                  {(["edit", "delete"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className="btn btn-sm"
                      aria-label={`${t(mode === "edit" ? "edit" : "capDelete")}: ${label(c)}`}
                      onClick={() => onEdit({ mode, cap: { ...c, id: c.id as string }, label: label(c) })}
                    >
                      {t(mode === "edit" ? "edit" : "capDelete")}
                    </button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Budget caps from `quota.usage`. Editing is a policy write, offered only while
 * the server serves it to this person (`spend-caps`). A failure here is a quiet inline line: the page-level notice
 * stays the screen's only primary action. A monthly cap of `null` is the
 * server saying none is set, which is not the same as not reporting one.
 * A cap scoped to one run origin is its own row, labelled with that origin
 * (in label order), and never stands in for the workspace monthly cap.
 * Below them, every cap the server lists, with its current window (`CapList`).
 */
export function LimitsCard() {
  const t = useT(usageMessages);
  const locale = useLocale();
  const quota = useQuotaUsage();
  const editable = useAvailability("spend-caps") === "live";
  const gate = useGateReason("spend-caps");
  const [editing, setEditing] = useState<CapEdit>();
  const failure = useReadFailure(quota.error);
  const q = quota.data;
  const money = (n: number | undefined): ReactNode => (n === undefined ? <NotReported /> : formatMoney(n, q?.currency, locale));
  const originLabel = (origin: string | null) => {
    const known = origin === null ? undefined : ORIGIN_LABELS.get(origin);
    if (known) return t(known);
    // An origin the app does not know is shown as sent (`shownText`).
    const shown = origin === null ? undefined : shownText(origin);
    return shown ? t("originOther", { origin: shown }) : t("originUnknown");
  };
  const originRows = (q?.originCaps ?? [])
    .map((c, i) => {
      const origin = originLabel(c.origin);
      return { key: `${i}:${c.origin ?? ""}`, origin, label: t("originMonthlyCap", { origin }), cap: c.monthlyCap };
    })
    .sort((a, b) => a.label.localeCompare(b.label, locale));
  return (
    <section className="card pad col" aria-labelledby="ak-limits">
      <b id="ak-limits">{t("limits")}</b>
      {quota.isPending ? (
        <Skeleton lines={3} />
      ) : quota.isError && failure.kind === "denied" ? (
        // Spend caps are an owner-or-admin read: a refusal is an answer, not a failure to retry.
        <span className="small muted">{t("limitsAdminOnly")}</span>
      ) : quota.isError ? (
        <div className="row wrap small muted">
          <span className="grow">{t("limitsError")}</span>
          {failure.retryable && (
            <RetryAction failure={failure} error={quota.error} onRetry={() => void refetchPressed(quota)} className="btn btn-sm" />
          )}
        </div>
      ) : (
        (() => {
          const rows = (describedBy?: string) => (
            <div className="col" style={{ flexBasis: "100%" }}>
              {q?.monthlyCap === undefined && q?.perAgentDaily === undefined && (
                <span className="small muted">{t("limitsUnavailable")}</span>
              )}
              <div className="row s13">
                <span className="grow">{t("monthlyCap")}</span>
                <span className="mono">{q?.monthlyCap === null ? t("noMonthlyCap") : money(q?.monthlyCap)}</span>
                {describedBy && (
                  <OffButton className="btn btn-sm" describedBy={describedBy} label={`${t("edit")}: ${t("monthlyCap")}`}>
                    {t("edit")}
                  </OffButton>
                )}
              </div>
              {q?.monthlyCap === 0 && <span className="small muted">{t("zeroMonthlyCap")}</span>}
              {originRows.map((r) => (
                <Fragment key={r.key}>
                  <div className="row s13">
                    <span className="grow">{r.label}</span>
                    <span className="mono">{money(r.cap)}</span>
                  </div>
                  {r.cap === 0 && <span className="small muted">{t("zeroOriginCap", { origin: r.origin })}</span>}
                </Fragment>
              ))}
              <div className="row s13">
                <span className="grow">{t("perAgentDay")}</span>
                <span className="mono">{money(q?.perAgentDaily)}</span>
                {describedBy && (
                  <OffButton className="btn btn-sm" describedBy={describedBy} label={`${t("edit")}: ${t("perAgentDay")}`}>
                    {t("edit")}
                  </OffButton>
                )}
              </div>
              {q?.atLimit && (
                <div className="row s13 wrap">
                  <span className="grow">{t("atLimit")}</span>
                  <span>{q.atLimit === "pause-agents" ? t("pauseAgents") : t("notifyOnly")}</span>
                </div>
              )}
              {q?.caps && <CapList caps={q.caps} originLabel={originLabel} onEdit={describedBy ? undefined : setEditing} />}
              {!describedBy && (
                <div className="row">
                  <button type="button" className="btn btn-sm" onClick={() => setEditing({ mode: "create" })}>
                    {t("capAdd")}
                  </button>
                </div>
              )}
            </div>
          );
          if (editable) return rows();
          const why =
            gate === "scope-required"
              ? "editSignInAgain"
              : gate === "forbidden"
                ? "editForbidden"
                : gate === "off"
                  ? "editSwitchedOff"
                  : "editOff";
          return <ActionsOff reason={t(why)}>{(describedBy) => rows(describedBy)}</ActionsOff>;
        })()
      )}
      {editing && <CapDialog edit={editing} onClose={() => setEditing(undefined)} />}
    </section>
  );
}
