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
type Standing = "waiting" | "approved" | "finished" | "denied" | "lapsed" | "unchecked";

const STANDING: Readonly<Record<string, Standing>> = {
  pending: "waiting",
  approved: "approved",
  executing: "finished",
  completed: "finished",
  denied: "denied",
  expired: "lapsed",
  cancelled: "lapsed",
  revoked: "lapsed",
  failed: "lapsed",
};

function useStanding(change: AgentChange): { standing: Standing; past: boolean } {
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
  const read = (query.data && STANDING[query.data.state]) || "unchecked";
  // A "waiting" kept from before a failed read says nothing about now.
  const standing = read === "waiting" && query.isError ? "unchecked" : read;
  // Only a decision known to be still awaited lapses with the deadline. A grant runs from the
  // decision, so one that cannot be read stays applicable and the server answers.
  return { standing: past && standing === "waiting" ? "lapsed" : standing, past };
}

function Card({
  change,
  sending,
  replacing,
  send,
  askAgain,
  forget,
  onReview,
}: {
  change: AgentChange;
  sending: boolean;
  /** The request asked in this one's place is on its way. */
  replacing: boolean;
  send: (change: AgentChange) => Promise<ChangeResult | undefined>;
  askAgain: (change: AgentChange) => Promise<ChangeResult | undefined>;
  forget: (key: string) => void;
  onReview: (agentId: string, name: string) => void;
}) {
  const t = useT(adminMessages);
  const locale = useLocale();
  const scope = useWorkScope();
  const { standing, past } = useStanding(change);
  const [problem, setProblem] = useState<ChangeProblem>();
  const [asking, setAsking] = useState(false);
  // A spent approval stays spent until its replacement is accepted, which removes this card.
  const { approval, spent } = change;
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
            : standing === "finished"
              ? t("finished")
              : standing === "unchecked" && past
                ? t("uncheckedPast")
                : deadline && !Number.isNaN(deadline.getTime())
                  ? t("waiting", { time: formatDateTime(deadline, locale) })
                  : t("waitingPlain");

  const press = async (run: typeof send) => {
    setProblem(undefined);
    const result = await run(change);
    if (result?.kind === "problem") setProblem(result.problem);
  };
  const replace = async () => {
    setAsking(true);
    await press(askAgain);
    setAsking(false);
  };
  const busy = sending || asking || replacing;

  return (
    <li className="card pad col" style={{ gap: 8 }}>
      <b>{t(`what_${change.kind}`, { name: change.name })}</b>
      {!spent && (
        <span className="s13" role="status">
          {says}
        </span>
      )}
      {approval && !over && !spent && !past && standing === "unchecked" && <span className="small muted">{t("applyUnchecked")}</span>}
      {(problem || spent) && <ProblemNote problem={problem ?? "approval"} />}
      <div className="row wrap" style={{ gap: 8 }}>
        {!over && !stale && !spent && (!approval || standing !== "waiting") && (
          <Button variant="primary" small disabled={sending} onClick={() => void press(send)}>
            {sending ? t("sending") : !approval ? t("sendAgain") : standing === "finished" ? t("checkResult") : t(`apply_${change.kind}`)}
          </Button>
        )}
        {spent && !stale && (
          <Button variant="primary" small disabled={busy} onClick={() => void replace()}>
            {busy ? t("sending") : t("askAgain")}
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
        <Button small disabled={busy} onClick={() => forget(change.key)}>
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
  const { changes, isSending, send, askAgain, forget } = useAgentChanges();
  const [done, setDone] = useState<"done_create" | "done_tools" | "alreadyInPlace">();
  const noting = (run: typeof send) => async (change: AgentChange) => {
    const result = await run(change);
    if (result?.kind === "done") setDone(result.already ? "alreadyInPlace" : `done_${change.kind}`);
    return result;
  };
  if (!changes.length && !done) return null;
  return (
    <section className="col" style={{ gap: 8 }} aria-label={t("waitingTitle")}>
      {done && <p role="status">{t(done)}</p>}
      {changes.length > 0 && (
        <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }}>
          {changes.map((c) => (
            <Card
              key={c.key}
              change={c}
              sending={isSending(c.key)}
              replacing={!!c.replacement && isSending(c.replacement)}
              send={noting(send)}
              askAgain={noting(askAgain)}
              forget={forget}
              onReview={onReview}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
