import type { AgentToolsBody } from "@dewee/core";
import { Button, Dialog, Skeleton } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  type ChangeProblem,
  parseToolPreview,
  previewProblem,
  type ToolPolicy,
  type ToolPreview,
  useAgentChanges,
} from "../../features/agents/admin";
import { LoadError } from "../../features/agents/ui";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { adminMessages } from "./admin-messages";
import { ProblemNote } from "./admin-shared";
import { blockedBy, capabilityNames, changeFor, emptiesAllowList, type Tier, tierOf } from "./tool-tiers";

const TIERS: readonly Tier[] = ["allowed", "default", "never"];

export function PermissionsDialog({ agentId, name, onClose }: { agentId?: string; name: string; onClose: () => void }) {
  const t = useT(adminMessages);
  return (
    <Dialog open={agentId !== undefined} onClose={onClose} title={t("permsTitle", { name })}>
      {agentId !== undefined && <Permissions agentId={agentId} name={name} onClose={onClose} />}
    </Dialog>
  );
}

function Permissions({ agentId, name, onClose }: { agentId: string; name: string; onClose: () => void }) {
  const t = useT(adminMessages);
  const { transport } = useRuntime();
  const workspace = useSession((s) => s.workspace?.id ?? "none");
  const { owner, send } = useAgentChanges();
  const [wanted, setWanted] = useState<Record<string, Tier>>({});
  const [review, setReview] = useState<{ body: AgentToolsBody; preview: ToolPreview }>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ChangeProblem>();
  const [sent, setSent] = useState<"pendingNote" | "done_tools" | "problem_unknown">();

  const preview = async (body: AgentToolsBody): Promise<ToolPreview> => {
    const raw = await transport.request("agents.tools.write", {
      agentId,
      body: { ...body, validate_only: true },
      idempotencyKey: globalThis.crypto.randomUUID(),
    });
    const parsed = parseToolPreview(raw);
    if (!parsed) throw new Error("unreadable preview");
    return parsed;
  };
  // The current rules are a preview of no change: nothing is written and nobody is asked.
  const current = useQuery({
    queryKey: [workspace, "agents.tools", agentId],
    queryFn: () => preview({}),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  if (sent)
    return (
      <div className="col" style={{ gap: 12, padding: 20 }}>
        <p role="status">{t(sent)}</p>
        <div className="row">
          <Button variant="primary" onClick={onClose}>
            {t("close")}
          </Button>
        </div>
      </div>
    );
  if (current.isError) {
    const why = previewProblem(current.error, transport.state());
    return (
      <div className="col" style={{ gap: 12, padding: 20 }}>
        {why === "preview" ? (
          <LoadError error={current.error} onRetry={() => void current.refetch()} busy={current.isFetching} />
        ) : (
          <>
            <ProblemNote problem={why} />
            <div className="row">
              <Button disabled={current.isFetching} onClick={() => void current.refetch()}>
                {t("tryAgain")}
              </Button>
            </div>
          </>
        )}
      </div>
    );
  }
  if (!current.data)
    return (
      <div style={{ padding: 20 }}>
        <Skeleton lines={5} />
      </div>
    );

  const policy = current.data.current;
  const rows = capabilityNames(policy);
  const label = (tool: string) => {
    const group = rows.groups.get(tool);
    return group ? t(group) : tool;
  };
  const stateLabel = (of: ToolPolicy, tier: Tier) => t(tier === "default" && of.allow.length ? "state_unlisted" : `state_${tier}`);
  /** The group still set to Never that blocks `tool`. */
  const lockedBy = (tool: string) => {
    const group = blockedBy(policy, tool);
    return group && (wanted[group] ?? "never") === "never" ? group : undefined;
  };
  const chosen = Object.fromEntries(Object.entries(wanted).filter(([tool, tier]) => tier !== tierOf(policy, tool) && !lockedBy(tool)));
  const changed = Object.keys(chosen).length > 0;
  const lastAllowed = emptiesAllowList(policy, chosen);

  const doReview = async () => {
    const body = changeFor(policy, chosen);
    setBusy(true);
    setProblem(undefined);
    try {
      setReview({ body, preview: await preview(body) });
    } catch (error) {
      setProblem(previewProblem(error, transport.state()));
    } finally {
      setBusy(false);
    }
  };

  if (review) {
    const lines = rows.names.flatMap((tool) => {
      const from = tierOf(review.preview.current, tool);
      const to = tierOf(review.preview.result, tool);
      return from === to
        ? []
        : [
            t("changeLine", {
              tool: label(tool),
              from: stateLabel(review.preview.current, from),
              to: stateLabel(review.preview.result, to),
            }),
          ];
    });
    const confirm = async () => {
      setBusy(true);
      setProblem(undefined);
      const result = await send({
        kind: "tools",
        agentId,
        key: globalThis.crypto.randomUUID(),
        name,
        // The version reviewed, so a change made since is refused and never overwritten.
        body: { ...review.body, expected_version: review.preview.version },
      });
      setBusy(false);
      if (!result) return;
      if (result.kind === "pending") setSent("pendingNote");
      else if (result.kind === "done") setSent("done_tools");
      else if (result.problem === "unknown") setSent("problem_unknown");
      else {
        setProblem(result.problem);
        if (result.problem === "changed") {
          setReview(undefined);
          setWanted({});
          void current.refetch();
        }
      }
    };
    return (
      <div className="col" style={{ gap: 12, padding: 20 }}>
        <b>{t("reviewPerms")}</b>
        {lines.length ? (
          <ul className="col s13" style={{ margin: 0, gap: 4 }}>
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <p>{t("sameResult")}</p>
        )}
        {problem && <ProblemNote problem={problem} />}
        <div className="row wrap" style={{ gap: 8 }}>
          <Button variant="primary" disabled={busy || !owner || !lines.length} onClick={() => void confirm()}>
            {busy ? t("sending") : t("sendApproval")}
          </Button>
          <Button disabled={busy} onClick={() => setReview(undefined)}>
            {t("back")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="col" style={{ gap: 12, padding: 20 }}>
      <p>{t("permsIntro")}</p>
      {policy.profile && <p className="small muted">{t("permsProfile", { profile: policy.profile })}</p>}
      {policy.allow.length > 0 && <p className="small muted">{t("permsAllowList")}</p>}
      {rows.names.map((tool) => {
        const now = tierOf(policy, tool);
        const group = lockedBy(tool);
        const value = group ? "never" : (wanted[tool] ?? now);
        // "Listed" is only ever a state to keep, never one to choose.
        const tiers: readonly Tier[] = now === "listed" ? ["allowed", "listed", "default", "never"] : TIERS;
        return (
          <div key={tool} className="col" style={{ gap: 4 }}>
            <label className="row wrap s13" style={{ gap: 8 }}>
              <span className="grow">{label(tool)}</span>
              <select
                className="input"
                style={{ width: "auto" }}
                value={value}
                disabled={!!group}
                onChange={(e) => setWanted({ ...wanted, [tool]: e.target.value as Tier })}
              >
                {tiers.map((tier) => (
                  <option key={tier} value={tier}>
                    {stateLabel(policy, tier)}
                  </option>
                ))}
              </select>
            </label>
            {group && <span className="small muted">{t("blockedByGroup", { group: label(group) })}</span>}
          </div>
        );
      })}
      <span className="small muted">{t("permsAsks")}</span>
      {lastAllowed && (
        <span className="small" role="alert">
          {t("lastAllowed")}
        </span>
      )}
      {problem && <ProblemNote problem={problem} />}
      <div className="row wrap" style={{ gap: 8 }}>
        <Button variant="primary" disabled={busy || !changed || lastAllowed} onClick={() => void doReview()}>
          {busy ? t("reviewing") : t("review")}
        </Button>
        {!changed && <span className="small muted">{t("noChange")}</span>}
      </div>
    </div>
  );
}
