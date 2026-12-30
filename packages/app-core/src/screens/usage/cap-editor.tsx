import { CAP_WINDOWS, type CapUpdateBody, type CapWindow, RpcError, relayCodeOf, type Transport } from "@dewee/core";
import { Button, Dialog, Icon } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type CapPolicy, parseQuota } from "../../features/agents/usage-model";
import { useRuntime, useT } from "../../runtime";
import { usageMessages } from "./messages";

export type CapEdit = { mode: "create" } | { mode: "edit" | "delete"; cap: CapPolicy & { id: string }; label: string };

type Problem =
  | "capInvalid"
  | "capStale"
  | "capGone"
  | "capAgentBudget"
  | "capForbidden"
  | "capScope"
  | "capOffServer"
  | "capRefused"
  | "capLimited"
  | "capUnknown";

const WINDOW_NAMES = { hour: "windowHour", day: "windowDay", week: "windowWeek", month: "windowMonth" } as const;
/** Decimal places of a money amount: the server counts in millionths. */
const COST_PLACES = 6;

/**
 * A typed limit, read digit by digit so no amount is lost to floating point: `null` when empty,
 * `undefined` when it is not one the server takes (a number above 0 with at most `places` decimals).
 */
function limitOf(text: string, places: number): number | null | undefined {
  if (text.trim() === "") return null;
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text.trim());
  const [, whole = "", fraction = ""] = match ?? [];
  if (!match || whole + fraction === "" || fraction.length > places) return undefined;
  const n = Number(whole + fraction.padEnd(places, "0"));
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function problemOf(error: unknown): Problem {
  const code = relayCodeOf(error);
  if (code === "conflict") return "capAgentBudget";
  if (code === "not_found") return "capGone";
  if (code === "forbidden") return "capForbidden";
  if (code === "scope_required") return "capScope";
  if (code === "client_unavailable") return "capOffServer";
  if (code === "invalid_request") return "capRefused";
  if (code === "rate_limited" || (error instanceof RpcError && error.code === "RESOURCE_EXHAUSTED")) return "capLimited";
  return "capUnknown";
}

/** The cap as the server has it now, so a change is not made over one that moved. */
async function readCap(transport: Transport, id: string) {
  const limits = parseQuota(await transport.request("quota.usage", undefined, { fresh: true }));
  return limits.caps?.find((c) => c.id === id);
}

/** Add, change or delete one cap. The server alone decides who may, and what a cap stops. */
export function CapDialog({ edit, onClose }: { edit: CapEdit; onClose: () => void }) {
  const t = useT(usageMessages);
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const [cap, setCap] = useState(edit.mode === "create" ? undefined : edit.cap);
  const [window, setWindow] = useState<CapWindow>("month");
  const [cost, setCost] = useState(cap?.costLimit?.toString() ?? "");
  const [tokens, setTokens] = useState(cap?.tokenLimit?.toString() ?? "");
  const [on, setOn] = useState(cap?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const title = t(edit.mode === "create" ? "capAdd" : edit.mode === "edit" ? "capEditTitle" : "capDeleteTitle");

  const reread = () => void qc.invalidateQueries({ predicate: (q) => /^(quota|usage)\./.test(String(q.queryKey[1])) });

  async function send() {
    if (busy) return;
    // A field left as the cap has it is not sent, so it is not checked either: a cap read with a
    // limit of 0 stays editable.
    const costKept = cost === (cap?.costLimit?.toString() ?? "");
    const tokensKept = tokens === (cap?.tokenLimit?.toString() ?? "");
    const costMicros = costKept ? undefined : limitOf(cost, COST_PLACES);
    const tokenLimit = tokensKept ? undefined : limitOf(tokens, 0);
    const bad = (kept: boolean, value: number | null | undefined) => !kept && value === undefined;
    const empty = (text: string) => text.trim() === "";
    if (edit.mode !== "delete" && (bad(costKept, costMicros) || bad(tokensKept, tokenLimit) || (empty(cost) && empty(tokens))))
      return setProblem("capInvalid");
    setBusy(true);
    setProblem(undefined);
    try {
      if (edit.mode === "create") {
        await transport.request("usage.caps.create", {
          policy: {
            window,
            enabled: on,
            ...(typeof costMicros === "number" ? { max_cost_micros: costMicros } : {}),
            ...(typeof tokenLimit === "number" ? { max_tokens: tokenLimit } : {}),
          },
        });
      } else if (cap) {
        let now: CapPolicy | undefined;
        try {
          now = await readCap(transport, cap.id);
        } catch (error) {
          // Nothing was sent yet.
          setProblem(problemOf(error) === "capForbidden" ? "capForbidden" : "capStale");
          return;
        }
        if (!now) return setProblem("capGone");
        if (now.updatedAt !== cap.updatedAt) {
          // Show what it says now and ask again.
          setCap({ ...now, id: cap.id });
          setCost(now.costLimit?.toString() ?? "");
          setTokens(now.tokenLimit?.toString() ?? "");
          setOn(now.enabled);
          reread();
          return setProblem("capStale");
        }
        if (edit.mode === "delete") await transport.request("usage.caps.delete", { policyId: cap.id });
        else {
          const policy: CapUpdateBody = {
            ...(costMicros !== undefined ? { max_cost_micros: costMicros } : {}),
            ...(tokenLimit !== undefined ? { max_tokens: tokenLimit } : {}),
            ...(on !== cap.enabled ? { enabled: on } : {}),
          };
          if (Object.keys(policy).length) await transport.request("usage.caps.update", { policyId: cap.id, policy });
        }
      }
      reread();
      onClose();
    } catch (error) {
      // The host already rechecks capabilities on a refusal. Reading them again here would, on a
      // lost connection, replace the screen and lose that a create may already be in.
      setProblem(problemOf(error));
      reread();
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    if (!busy) onClose();
  };
  // An unconfirmed create is never sent again from this dialog: it could add a second cap.
  const spent = edit.mode === "create" && problem === "capUnknown";
  return (
    <Dialog open onClose={close} title={title}>
      <form
        className="col pad"
        style={{ gap: 14 }}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="row">
          <b className="grow">{title}</b>
          <button type="button" className="btn-g" aria-label={t("capClose")} onClick={close}>
            <Icon name="close" size={16} />
          </button>
        </div>
        {edit.mode !== "create" && <span className="s13">{edit.label}</span>}
        {edit.mode === "delete" ? (
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("capDeleteBody")}
          </p>
        ) : (
          <fieldset className="col" style={{ gap: 14, border: 0, margin: 0, padding: 0 }} disabled={busy}>
            {edit.mode === "create" && (
              <label className="field">
                {t("capWindow")}
                <select className="input" value={window} onChange={(e) => setWindow(e.target.value as CapWindow)}>
                  {CAP_WINDOWS.map((w) => (
                    <option key={w} value={w}>
                      {t(WINDOW_NAMES[w])}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {edit.mode === "create" && <span className="small muted">{t("capNewScope")}</span>}
            <label className="field">
              {t("capCost")}
              <input className="input" inputMode="decimal" autoComplete="off" value={cost} onChange={(e) => setCost(e.target.value)} />
            </label>
            <label className="field">
              {t("capTokenLimit")}
              <input className="input" inputMode="numeric" autoComplete="off" value={tokens} onChange={(e) => setTokens(e.target.value)} />
            </label>
            <span className="small muted">{t("capLimitHint")}</span>
            <label className="row s13" style={{ gap: 8 }}>
              <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
              {t("capEnabled")}
            </label>
          </fieldset>
        )}
        {problem && (
          <div className="small" role="alert">
            {t(problem === "capUnknown" && edit.mode === "create" ? "capCreateUnknown" : problem)}
          </div>
        )}
        <div className="row wrap">
          <Button onClick={close}>{t(spent ? "capClose" : "capCancel")}</Button>
          <span className="grow" />
          {!spent && problem !== "capGone" && (
            <Button type="submit" variant={edit.mode === "delete" ? "danger" : "primary"} disabled={busy}>
              {t(busy ? "capSaving" : edit.mode === "delete" ? "capDelete" : "capSave")}
            </Button>
          )}
        </div>
      </form>
    </Dialog>
  );
}
