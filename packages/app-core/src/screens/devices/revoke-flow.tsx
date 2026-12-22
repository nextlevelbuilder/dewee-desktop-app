import { type ConnectionState, isNoAnswer } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { newIdempotencyKey } from "../../features/sharing/use-grants";
import { safeReturnPath } from "../../features/work/return-path";
import { useRuntime } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";

export type RevokeResult =
  | { kind: "done" }
  | { kind: "unknown" }
  | { kind: "signed-out" }
  | { kind: "denied" }
  | { kind: "gone" }
  | { kind: "busy" }
  | { kind: "final" };

/**
 * What a failed revoke means, by the rules every lane shares for side effects
 * (`classifyEffect`, as the work lane's `sideEffectOutcome`). Only a definite refusal is
 * "not revoked"; no answer, a server failure, an unflagged unavailable and any code this
 * client does not know are an unknown outcome, reconciled by reading the list again.
 * `connection` is the transport's state when the failure is handled.
 */
export function revokeFailure(err: unknown, connection: ConnectionState): RevokeResult {
  const c = classifyEffect(err, connection);
  // Held by this client before anything was sent: nothing happened on the server.
  if (c.held) return { kind: "busy" };
  if (isNoAnswer(err) || c.mayHaveRun) return { kind: "unknown" };
  switch (c.kind) {
    case "signed-out":
      return { kind: "signed-out" };
    case "denied":
    case "not-member":
      return { kind: "denied" };
    case "not-found":
      return { kind: "gone" };
    case "invalid":
    case "unsupported":
      return { kind: "final" };
    case "unavailable":
    case "rate-limited":
      // Only the server's own flag says the revoke was not made; the kind's default is a guess.
      return c.serverRetryable ? { kind: "busy" } : { kind: "unknown" };
    case "unknown":
      return { kind: "unknown" };
  }
}

const TONE: Record<RevokeResult["kind"], "ok" | "warn" | "bad"> = {
  done: "ok",
  unknown: "warn",
  "signed-out": "warn",
  denied: "bad",
  gone: "bad",
  busy: "bad",
  final: "bad",
};

/** The localised words of one kind of revoke: a grant's or a device's. */
export interface RevokeWords {
  title: string;
  /** Names what is revoked, from whom and where. */
  body: string;
  /** What the revoke does not change, or what follows from it. */
  note: string;
  keep: string;
  confirm: string;
  pending: string;
  close: string;
  tryAgain: string;
  signIn: string;
  /** Title and body per result. */
  results: Record<RevokeResult["kind"], readonly [string, string]>;
}

interface RevokeCallbacks {
  onSuccess: (answer: "revoked" | "unknown") => void;
  onError: (err: unknown) => void;
}

/**
 * One revoke action, from confirmation to answer. The idempotency key is made when the
 * person confirms, kept for this action's Try again, and dropped with the dialog, so a
 * new action always sends a new key. Never optimistic: the row changes only when the
 * list is read again. `stillActive` says that the list was read again without error and
 * still shows the item, the only state in which Try again (with the same key) is offered.
 */
export function RevokeFlow({
  words,
  pending,
  stillActive,
  onRevoke,
  onClose,
}: {
  words: RevokeWords;
  pending: boolean;
  stillActive: boolean;
  onRevoke: (idempotencyKey: string, callbacks: RevokeCallbacks) => void;
  onClose: () => void;
}) {
  const { transport } = useRuntime();
  const location = useLocation();
  const key = useRef<string | null>(null);
  const [result, setResult] = useState<RevokeResult | null>(null);
  const send = () => {
    if (pending) return;
    key.current ??= newIdempotencyKey();
    setResult(null);
    onRevoke(key.current, {
      onSuccess: (answer) => setResult({ kind: answer === "revoked" ? "done" : "unknown" }),
      onError: (err) => setResult(revokeFailure(err, transport.state())),
    });
  };
  const heading = (
    <h2 className="h2" style={{ margin: 0 }}>
      {words.title}
    </h2>
  );
  if (pending)
    return (
      <div className="col" style={{ gap: 14, padding: 20 }}>
        {heading}
        <div role="status" aria-busy="true">
          <Chip tone="warn">{words.pending}</Chip>
        </div>
      </div>
    );
  if (result) {
    const again = (result.kind === "busy" || result.kind === "unknown") && stillActive;
    const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
    const [title, body] = words.results[result.kind];
    const tone = TONE[result.kind];
    return (
      <div className="col" style={{ gap: 14, padding: 20 }}>
        {heading}
        <div role={tone === "bad" ? "alert" : "status"} className="col" style={{ gap: 8 }}>
          <span>
            <Chip tone={tone}>{title}</Chip>
          </span>
          <p className="s13" style={{ margin: 0 }}>
            {body}
          </p>
        </div>
        <div className="row wrap">
          <Button onClick={onClose}>{words.close}</Button>
          {again && (
            <Button variant="danger" onClick={send}>
              {words.tryAgain}
            </Button>
          )}
          {result.kind === "signed-out" && (
            <Link className="btn-p" to="/login" state={from ? { from } : undefined}>
              {words.signIn}
            </Link>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="col" style={{ gap: 14, padding: 20 }}>
      {heading}
      <p className="s13" style={{ margin: 0 }}>
        {words.body}
      </p>
      <p className="s13 sub" style={{ margin: 0 }}>
        {words.note}
      </p>
      <div className="row wrap">
        <Button onClick={onClose}>{words.keep}</Button>
        <Button variant="danger" onClick={send}>
          {words.confirm}
        </Button>
      </div>
    </div>
  );
}
