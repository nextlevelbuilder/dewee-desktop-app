import { formatDateTime } from "@dewee/core";
import { Button } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { type AgentChange, type ChangeProblem, type ChangeResult, useAgentChanges } from "../../features/agents/admin";
import { useIsPast } from "../../features/work/clock";
import { useWorkScope } from "../../features/work/hooks";
import { parseCaseOne } from "../../features/work/interactions";
import { reviewLinkState } from "../../features/work/return-path";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { adminMessages } from "./admin-messages";
import { ProblemNote } from "./admin-shared";

/** How often an approval still waiting is read again. */
export const APPROVAL_RECHECK_MS = 15_000;

/** What the approval's case says; `unchecked` when this app cannot read it. */
type Standing = "waiting" | "approved" | "denied" | "lapsed" | "unchecked";

const STANDING: Readonly<Record<string, Standing>> = {
  pending: "waiting",
  approved: "approved",
  executing: "approved",
  completed: "approved",
  denied: "denied",
  expired: "lapsed",
  cancelled: "lapsed",
  revoked: "lapsed",
  failed: "lapsed",
};

function useStanding(change: AgentChange): Standing {
  const { transport } = useRuntime();
  const workspace = useSession((s) => s.workspace?.id ?? "none");
  const readable = useAvailability("inbox") === "live";
  const id = change.approval?.id;
  const query = useQuery({
    queryKey: [workspace, "agents.approval", id],
    enabled: readable && !!id,
    queryFn: async ({ signal }) => parseCaseOne(await transport.request("interaction.get", { caseId: id }, { signal, background: true })),
    retry: false,
    refetchInterval: (q) => (q.state.data && q.state.data.state !== "pending" ? false : APPROVAL_RECHECK_MS),
    refetchOnWindowFocus: true,
  });
  const deadline = change.approval?.deadline ? Date.parse(change.approval.deadline) : Number.NaN;
  const past = useIsPast(Number.isNaN(deadline) ? null : new Date(deadline));
  const standing = (query.data && STANDING[query.data.state]) || "unchecked";
  // A decision already made stands; only one still awaited lapses with the deadline.
  return past && (standing === "waiting" || standing === "unchecked") ? "lapsed" : standing;
}

function Card({
  change,
  sending,
  send,
  forget,
  onReview,
}: {
  change: AgentChange;
  sending: boolean;
  send: (change: AgentChange) => Promise<ChangeResult | undefined>;
  forget: (key: string) => void;
  onReview: (agentId: string, name: string) => void;
}) {
  const t = useT(adminMessages);
  const locale = useLocale();
  const scope = useWorkScope();
  const standing = useStanding(change);
  const [problem, setProblem] = useState<ChangeProblem>();
  const { approval } = change;
  const over = !!approval && (approval.denyOnly || standing === "denied" || standing === "lapsed");
  const stale = problem === "changed" && change.kind === "tools";
  const deadline = approval?.deadline ? new Date(approval.deadline) : null;

  const says = !approval
    ? t("notSent")
    : approval.denyOnly
      ? t("denyOnly")
      : standing === "denied"
        ? t("denied")
        : standing === "lapsed"
          ? t("lapsed")
          : standing === "approved"
            ? t("approved")
            : deadline && !Number.isNaN(deadline.getTime())
              ? t("waiting", { time: formatDateTime(deadline, locale) })
              : t("waitingPlain");

  const press = async () => {
    setProblem(undefined);
    const result = await send(change);
    if (result?.kind === "problem") setProblem(result.problem);
  };

  return (
    <li className="card pad col" style={{ gap: 8 }}>
      <b>{t(`what_${change.kind}`, { name: change.name })}</b>
      <span className="s13" role="status">
        {says}
      </span>
      {approval && !over && standing === "unchecked" && <span className="small muted">{t("applyUnchecked")}</span>}
      {problem && <ProblemNote problem={problem} />}
      <div className="row wrap" style={{ gap: 8 }}>
        {!over && !stale && (!approval || standing === "approved" || standing === "unchecked") && (
          <Button variant="primary" small disabled={sending} onClick={() => void press()}>
            {sending ? t("sending") : approval ? t(`apply_${change.kind}`) : t("sendAgain")}
          </Button>
        )}
        {stale && change.kind === "tools" && (
          <Button
            variant="primary"
            small
            onClick={() => {
              forget(change.key);
              onReview(change.agentId, change.name);
            }}
          >
            {t("review")}
          </Button>
        )}
        {approval && !over && (
          <Link className="btn btn-sm" to="/inbox" state={{ ...reviewLinkState(scope), openCase: approval.id }}>
            {t("openInbox")}
          </Link>
        )}
        <Button small disabled={sending} onClick={() => forget(change.key)}>
          {over ? t("dismiss") : t("stopWaiting")}
        </Button>
      </div>
      {!over && approval && <span className="small muted">{t("stopWaitingNote")}</span>}
    </li>
  );
}

/** The person's requests about agents that have not been carried out yet. */
export function PendingChanges({ onReview }: { onReview: (agentId: string, name: string) => void }) {
  const t = useT(adminMessages);
  const { changes, isSending, send, forget } = useAgentChanges();
  const [done, setDone] = useState<AgentChange["kind"]>();
  if (!changes.length && !done) return null;
  return (
    <section className="col" style={{ gap: 8 }} aria-label={t("waitingTitle")}>
      {done && <p role="status">{t(`done_${done}`)}</p>}
      {changes.length > 0 && (
        <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }}>
          {changes.map((c) => (
            <Card
              key={c.key}
              change={c}
              sending={isSending(c.key)}
              send={async (change) => {
                const result = await send(change);
                if (result?.kind === "done") setDone(change.kind);
                return result;
              }}
              forget={forget}
              onReview={onReview}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
