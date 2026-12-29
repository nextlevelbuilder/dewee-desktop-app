import { type ConnectionState, INTERACTION_CONFLICT, interactionConflictCase, RpcError, relayCodeOf } from "@dewee/core";
import { type SideEffectOutcome, sideEffectOutcome } from "./outcome";
import { WireError } from "./wire";

/**
 * One fact of a case's action, shown whole. A withheld fact was too large to show (its value
 * says how large), so the case may only be denied.
 */
export interface CaseFact {
  label: string;
  value: string;
  withheld: boolean;
}

/**
 * An interaction case as the Inbox shows it: a question (`consultation`) or an approval an agent
 * asked a person. Built from the shape every host hands over (`mapInteractionCase` in
 * `@dewee/core`); a live chat takeover is never one of them.
 */
export interface InteractionCase {
  id: string;
  code: string;
  kind: "approval" | "consultation";
  /** The server's state; `pending` until someone decides it. */
  state: string;
  agentName: string;
  actionKind: string;
  /** Sent back with a decision, so the server refuses it when the action changed since it was reviewed. */
  actionHash: string;
  actionSummary: string;
  actionFacts: CaseFact[];
  risk: string;
  deadline: Date | null;
  decision: string;
  decidedAt: Date | null;
  /** The server says this person may decide it. */
  canDecide: boolean;
  createdAt: Date | null;
  /** The answer given to a question, read from the case detail. */
  response: string;
  /** The trace of the run that asked, as a bare UUID; empty when the server named none. */
  traceId: string;
  /** The options of a private choice; only the detail read carries them, and only to the person asked. */
  choice: CaseChoice | null;
}

export interface CaseChoice {
  title: string;
  body: string;
  multi: boolean;
  options: { id: string; label: string; description: string }[];
}

function parseChoice(v: unknown): CaseChoice | null {
  if (!isRec(v) || !Array.isArray(v.options)) return null;
  const options = v.options.flatMap((o) =>
    isRec(o) && typeof o.id === "string" && o.id !== "" ? [{ id: o.id, label: str(o.label), description: str(o.description) }] : [],
  );
  return options.length ? { title: str(v.title), body: str(v.body), multi: v.multi === true, options } : null;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const date = (v: unknown): Date | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? new Date(v) : null);

export function parseCase(raw: unknown): InteractionCase | null {
  if (!isRec(raw) || typeof raw.id !== "string" || raw.id === "") return null;
  if (raw.kind !== "approval" && raw.kind !== "consultation") return null;
  const facts = Array.isArray(raw.actionFacts) ? raw.actionFacts : [];
  return {
    id: raw.id,
    code: str(raw.code),
    kind: raw.kind,
    state: str(raw.state) || "unknown",
    agentName: str(raw.agentName),
    actionKind: str(raw.actionKind),
    actionHash: str(raw.actionHash),
    actionSummary: str(raw.actionSummary),
    actionFacts: facts.flatMap((f) =>
      isRec(f) && typeof f.label === "string" && typeof f.value === "string"
        ? [{ label: f.label, value: f.value, withheld: f.withheld === true }]
        : [],
    ),
    risk: str(raw.risk),
    deadline: date(raw.deadline),
    decision: str(raw.decision),
    decidedAt: date(raw.decidedAt),
    canDecide: raw.canDecide === true,
    createdAt: date(raw.createdAt),
    response: str(raw.response),
    traceId: str(raw.traceId),
    choice: parseChoice(raw.choice),
  };
}

/** The open cases list (`{cases, more}`). */
export function parseCaseList(raw: unknown): { items: InteractionCase[]; more: boolean } {
  const cases = isRec(raw) && Array.isArray(raw.cases) ? raw.cases : [];
  return { items: cases.flatMap((c) => parseCase(c) ?? []), more: isRec(raw) && raw.more === true };
}

/**
 * One case (`{case}`); null when it is a case of a kind this app does not show
 * (`mapInteractionOne`). Any other answer is a reply this app cannot read, and throws.
 */
export function parseCaseOne(raw: unknown): InteractionCase | null {
  if (isRec(raw) && raw.case === null) return null;
  const one = parseCase(isRec(raw) ? raw.case : undefined);
  if (one === null) throw new WireError("case");
  return one;
}

/** A case is approved only when every fact of its action can be shown. */
export const hasWithheldFact = (c: InteractionCase): boolean => c.actionFacts.some((f) => f.withheld);

/**
 * Why a case no longer takes a decision, as the server said: its action is not the one reviewed
 * (`changed`), it expired, or it was already decided.
 */
export type CaseConflictReason = "changed" | "expired" | "decided";

/**
 * Outcome of one case decision. Nothing is shown as decided until the server confirms it, and an
 * unknown outcome is reconciled by reading the case again, never by sending the decision again.
 */
export type CaseOutcome =
  /** The server applied the decision; `case` is the case as it now stands. */
  | { kind: "confirmed"; case: InteractionCase | null }
  /**
   * The server refused the decision because the case changed (409 `interaction_conflict`):
   * `case` is the case as the server returned it with the refusal.
   */
  | { kind: "conflict"; reason?: CaseConflictReason; case: InteractionCase | null }
  | Exclude<SideEffectOutcome, { kind: "confirmed" }>;

/**
 * Explains a failed case decision. A conflict carries its reason and the case as it stands; a
 * reused key means an earlier send may have applied, so it is an unknown outcome to reconcile.
 * Everything else follows the rules every side effect shares (`sideEffectOutcome`).
 */
export function caseOutcome(err: unknown, connection: ConnectionState): CaseOutcome {
  if (relayCodeOf(err) === INTERACTION_CONFLICT) {
    const reason = (err as { details?: { reason?: unknown } }).details?.reason;
    if (reason === "idempotency_key_reused") return { kind: "unknown" };
    const known: CaseConflictReason | undefined =
      reason === "action_mismatch"
        ? "changed"
        : reason === "case_expired"
          ? "expired"
          : reason === "already_resolved" || reason === "invalid_transition"
            ? "decided"
            : undefined;
    return { kind: "conflict", ...(known ? { reason: known } : {}), case: parseCase(interactionConflictCase(err)) };
  }
  const outcome = sideEffectOutcome(err, connection);
  // A prior-run hold belongs to exec approvals; a case refusal this app cannot read is re-checked.
  return outcome.kind === "confirmed" || outcome.kind === "prior-unknown" ? { kind: "unknown" } : outcome;
}

/**
 * The server does not serve the case list (a Gateway without the interaction routes answers it as
 * not found or not implemented). The Inbox then leaves the section out instead of reporting a
 * failure that would also hide what approvals and tasks already answered; a removed member is
 * told so by those reads.
 */
export function isCaseListNotServed(err: unknown): boolean {
  return (
    err instanceof RpcError && (err.code === "NOT_FOUND" || err.code === "NOT_IMPLEMENTED") && relayCodeOf(err) !== "interaction_forbidden"
  );
}
