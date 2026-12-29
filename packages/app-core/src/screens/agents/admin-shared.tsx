import type { ChangeProblem } from "../../features/agents/admin";
import { SignInAgain } from "../../features/work/parts";
import { useAvailability, useGateReason, useT } from "../../runtime";
import { adminMessages } from "./admin-messages";

/**
 * What this person may do about creating and changing agents here. `closed` covers a server or
 * build that does not offer it, where the screen says what it said before.
 */
export type AgentAdmin = "live" | "forbidden" | "scope" | "off" | "closed";

export function useAgentAdmin(): AgentAdmin {
  const availability = useAvailability("agent-admin");
  const reason = useGateReason("agent-admin");
  if (availability === "live") return "live";
  if (reason === "forbidden") return "forbidden";
  if (reason === "scope-required") return "scope";
  return reason === "off" ? "off" : "closed";
}

/** Why a request was not carried out, with the one next step a sign-in can be. */
export function ProblemNote({ problem }: { problem: ChangeProblem }) {
  const t = useT(adminMessages);
  return (
    <div role="alert" className="col" style={{ gap: 6 }}>
      <span className="s13">{t(`problem_${problem}`)}</span>
      {problem === "scope" && (
        <div className="row">
          <SignInAgain />
        </div>
      )}
    </div>
  );
}
