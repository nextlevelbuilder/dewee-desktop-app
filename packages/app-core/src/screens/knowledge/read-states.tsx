import { relayCodeOf } from "@dewee/core";
import { StateNotice } from "@dewee/ui";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { LoadError } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { knowledgeMessages } from "./messages";

/**
 * A failed Knowledge read. A member the document read rule does not admit is told who can let
 * them in, without a retry: the refusal is an answer, not a failure. Every other failure uses
 * the shared notice, with `notFoundBody` for a document that is gone or no longer visible.
 */
export function KnowledgeLoadError({ error, onRetry, notFoundBody }: { error: unknown; onRetry: () => void; notFoundBody?: string }) {
  const t = useT(knowledgeMessages);
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  if (failure.kind === "denied" && relayCodeOf(error) !== "scope_required" && !failure.noAnswer) {
    return (
      <StateNotice
        title={tl("deniedTitle")}
        body={t("deniedBody")}
        action={
          <Link className="btn" to="/">
            {tl("backHome")}
          </Link>
        }
      />
    );
  }
  return <LoadError error={error} onRetry={onRetry} notFoundBody={notFoundBody} />;
}

/** A refresh failed for a passing reason: what was read stays, said to be possibly out of date. */
export function StaleNote({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useT(knowledgeMessages);
  const failure = useReadFailure(error);
  return (
    <div className="row wrap small muted" role="status">
      <span className="grow">{t("stale")}</span>
      {failure.retryable && <RetryAction failure={failure} error={error} onRetry={onRetry} className="btn btn-sm" />}
    </div>
  );
}
