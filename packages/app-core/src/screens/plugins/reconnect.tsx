import { type ConnectionState, isNoAnswer, RpcError, relayCodeOf } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router";
import { isRec } from "../../features/agents/payload";
import { safeReturnPath } from "../../features/work/return-path";
import { useRuntime, useT } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { UnreadableReplyError } from "../../shared/read-failure";
import { useSession } from "../../shell/session";
import type { LiveConnector } from "./inventory";
import { pluginsMessages } from "./messages";
import { type AttemptScope, expired, type ReconnectAttempt, type ReconnectResult, reconnectAttempts, SAME_KEY } from "./reconnect-attempts";
import { useConnectors } from "./use-inventory";

export type { ReconnectResult } from "./reconnect-attempts";

type Key = keyof typeof pluginsMessages.en;

/** The relay code both hosts answer when the server's link is not on the signed-in server. */
export const HANDOFF_REFUSED = "handoff_refused";

/** A reconnect answer whose link this client will not open: not https, or with user info. */
export class RefusedLinkError extends Error {
  constructor() {
    super("The reconnect link is not one this app opens.");
    this.name = "RefusedLinkError";
  }
}

/** A console link as the screen keeps it: the link, and when the server said it stops working. */
export interface ReconnectLink {
  link: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

/**
 * The link of a reconnect answer (`{handoffUrl, expiresAt}`), checked once more where it is
 * opened: an absolute https URL with no user info. Each host already checked that it is on the
 * signed-in server or on the console origin that server advertises. A link the mapping refused (`linkRefused`) is refused here too; a reply
 * without a link is unreadable.
 */
export function reconnectLink(raw: unknown): ReconnectLink {
  if (isRec(raw) && raw.linkRefused === true) throw new RefusedLinkError();
  if (!isRec(raw) || typeof raw.handoffUrl !== "string" || typeof raw.expiresAt !== "string") {
    throw new UnreadableReplyError("connectors.reconnect: no link");
  }
  let link: URL;
  try {
    link = new URL(raw.handoffUrl);
  } catch {
    throw new RefusedLinkError();
  }
  if (link.protocol !== "https:" || link.username || link.password) throw new RefusedLinkError();
  const at = Date.parse(raw.expiresAt);
  // A time this client cannot read is taken as the server's own handoff life from now.
  return { link: link.href, expiresAt: Number.isNaN(at) ? Date.now() + HANDOFF_LIFE_MS : at };
}

/** The server's handoff life: a replay of the same key within it answers the same link. */
const HANDOFF_LIFE_MS = 10 * 60 * 1000;

/** A fresh idempotency key for one reconnect action. */
export function newReconnectKey(): string {
  return globalThis.crypto.randomUUID();
}

/** The server, principal and workspace the screen acts under now. */
function useAttemptScope(): AttemptScope {
  const server = useSession((s) => s.server ?? "");
  const principal = useSession((s) => s.user?.id ?? "");
  const ws = useSession((s) => s.workspace?.id ?? "none");
  return { server, principal, ws };
}

function useAttempt(scope: AttemptScope, connectorId: string): ReconnectAttempt | undefined {
  const store = reconnectAttempts(useQueryClient());
  return useSyncExternalStore(store.subscribe, () => store.get(scope, connectorId));
}

export interface ReconnectRequest {
  /** The server, principal and workspace the action was confirmed under; its outcome is kept there. */
  scope: AttemptScope;
  connectorId: string;
  /** One per person's reconnect action; the same key is sent again on that action's Try again. */
  idempotencyKey: string;
}

/**
 * Reconnects one connector: asks the server for the Dewee console page where an owner or admin
 * authorizes it again. Never retried automatically and never paused for the network (a paused
 * request would be sent later without the person). The request's own promise writes its outcome
 * to the action's attempt, so the attempt settles even when an account or workspace change
 * strips the mutation's callbacks, but only while that attempt is still this action, pending
 * under this key: an outcome for a slot that was cleared or given to a newer action is dropped
 * (and resolves to null). Then the connector list is read again, without waiting for it, so the
 * link opens at once.
 */
export function useReconnectConnector() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  return useMutation({
    mutationKey: [ws, "connectors.reconnect"],
    retry: false,
    networkMode: "always",
    mutationFn: async ({ scope, connectorId, idempotencyKey }: ReconnectRequest): Promise<ReconnectResult | null> => {
      let result: ReconnectResult;
      let wait = 0;
      try {
        const answer = reconnectLink(await transport.request("connectors.reconnect", { connectorId, idempotencyKey }));
        result = { kind: "done", ...answer };
      } catch (err) {
        result = reconnectFailure(err, transport.state());
        if (err instanceof RpcError) wait = err.retryAfterMs ?? 0;
      }
      const listKey = [scope.ws, "connectors.list"];
      const now = Date.now();
      const store = reconnectAttempts(qc);
      const current = store.get(scope, connectorId);
      // Only the action still waiting under this key takes the outcome. A slot cleared by an
      // account change, or since given to a newer action, is left alone, so a late answer never
      // replaces a write still in flight or hands its key to a Try again; nor is its link opened.
      if (current?.key !== idempotencyKey || !current.pending) return null;
      store.set(scope, connectorId, {
        key: idempotencyKey,
        pending: false,
        result,
        settledAt: now,
        listAnsweredAt: qc.getQueryState(listKey)?.dataUpdatedAt ?? 0,
        readyAt: now + wait,
      });
      // The list is read as `networkMode: "always"`, so this is asked online or not; a read that
      // fails leaves Try again hidden.
      void qc.invalidateQueries({ queryKey: listKey });
      return result;
    },
  });
}

/**
 * What a failed reconnect means, by the rules every lane shares for side effects
 * (`classifyEffect`). Only a definite refusal is final. No answer, a server failure, a reply
 * that could not be read and any code this client does not know are an unknown outcome: the
 * server may have written its audit row, so Try again sends the same key, which the server
 * answers with the same link. A link the hosts or this client refused is never opened and
 * never asked for again. The group switched off is final on either host, whatever code the
 * host maps it to (the web relay answers it as UNAVAILABLE).
 */
export function reconnectFailure(err: unknown, connection: ConnectionState): Exclude<ReconnectResult, { kind: "done" }> {
  if (err instanceof RefusedLinkError || relayCodeOf(err) === HANDOFF_REFUSED) return { kind: "link-refused" };
  if (err instanceof UnreadableReplyError) return { kind: "unknown" };
  if (relayCodeOf(err) === "client_unavailable") return { kind: "off" };
  const c = classifyEffect(err, connection);
  // Held by this client before anything was sent: nothing happened on the server.
  if (c.held) return { kind: "busy" };
  if (isNoAnswer(err) || c.mayHaveRun) return { kind: "unknown" };
  switch (c.kind) {
    case "signed-out":
      return { kind: "signed-out" };
    case "denied":
      // The server's role refusal: only a workspace owner or admin reconnects.
      return relayCodeOf(err) === "forbidden" ? { kind: "owner-only" } : { kind: "denied" };
    case "not-member":
      return { kind: "denied" };
    case "not-found":
      return { kind: "gone" };
    case "unsupported":
      return { kind: "off" };
    case "invalid":
      return { kind: "final" };
    case "unavailable":
    case "rate-limited":
      // Only the server's own flag says nothing was done; the kind's default is a guess.
      return c.serverRetryable ? { kind: "busy" } : { kind: "unknown" };
    case "unknown":
      return { kind: "unknown" };
  }
}

const RESULT_WORDS: Record<ReconnectResult["kind"], [Key, Key, "ok" | "warn" | "bad"]> = {
  done: ["reconnectDoneTitle", "reconnectDoneBody", "ok"],
  unknown: ["reconnectUnknownTitle", "reconnectUnknownBody", "warn"],
  "signed-out": ["reconnectNotDoneTitle", "reconnectSignedOutBody", "warn"],
  "owner-only": ["reconnectNotDoneTitle", "reconnectOwnerOnlyBody", "bad"],
  denied: ["reconnectNotDoneTitle", "reconnectDeniedBody", "bad"],
  gone: ["reconnectNotDoneTitle", "reconnectGoneBody", "bad"],
  off: ["reconnectNotDoneTitle", "reconnectOffBody", "bad"],
  busy: ["reconnectNotDoneTitle", "reconnectBusyBody", "bad"],
  final: ["reconnectNotDoneTitle", "reconnectFinalBody", "bad"],
  "link-refused": ["reconnectNotDoneTitle", "reconnectLinkRefusedBody", "bad"],
};

/**
 * Re-renders at `at` (once a second until then, and once when it passes); the caller reads
 * `Date.now()` at render, so the time shown is never older than the render.
 */
function useRerenderUntil(at: number) {
  const [, tick] = useState(0);
  const left = at - Date.now();
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(1000, left % 1000 || 1000));
    return () => clearTimeout(timer);
  });
}

/**
 * One reconnect action, from confirmation to answer, inside the screen's dialog. The idempotency
 * key is made when the person confirms and kept in the action's attempt (`ReconnectAttempt`),
 * which outlives the dialog while the action is in flight or not confirmed. An action that is
 * over is forgotten when the person closes the dialog; when the dialog mounts or unmounts without
 * being closed, a final outcome and an expired link are forgotten too, so a new action sends a new
 * key. On success the console link opens through the host's trusted path (`openExternal`: the
 * system browser on desktop, a new tab without an opener on web) if the dialog is still open, and
 * stays offered as a button until it expires, since a browser may block a window opened after a
 * wait. One status region, always present, announces the pending state and the outcome.
 */
export function ReconnectFlow({ connector, onClose }: { connector: LiveConnector; onClose: () => void }) {
  const t = useT(pluginsMessages);
  const { openExternal } = useRuntime();
  const qc = useQueryClient();
  const location = useLocation();
  const scope = useAttemptScope();
  const { server, principal, ws } = scope;
  const reconnect = useReconnectConnector();
  const attempt = useAttempt(scope, connector.id);
  // The list as read again after the answer: Try again waits for it, as any re-check does.
  const check = useConnectors();
  const waitId = useId();
  const name = connector.name;
  useEffect(() => {
    const store = reconnectAttempts(qc);
    const at = { server, principal, ws };
    store.tidy(at, connector.id);
    return () => store.tidy(at, connector.id);
  }, [qc, server, principal, ws, connector.id]);
  const pending = attempt?.pending === true;
  const result = attempt?.result && !expired(attempt.result) ? attempt.result : null;
  useRerenderUntil(attempt?.readyAt ?? 0);
  useRerenderUntil(result?.kind === "done" ? result.expiresAt : 0);
  const waitS = Math.max(0, Math.ceil(((attempt?.readyAt ?? 0) - Date.now()) / 1000));
  const send = () => {
    const store = reconnectAttempts(qc);
    const current = store.get(scope, connector.id);
    if (current?.pending) return;
    // Only an action whose outcome is not known, or was not taken, is asked again under its key.
    const key = current?.result && SAME_KEY.has(current.result.kind) ? current.key : newReconnectKey();
    store.set(scope, connector.id, { key, pending: true, result: null, settledAt: 0, listAnsweredAt: 0, readyAt: 0 });
    reconnect.mutate(
      { scope, connectorId: connector.id, idempotencyKey: key },
      { onSuccess: (outcome) => outcome?.kind === "done" && openExternal(outcome.link) },
    );
  };
  // Try again (with the same key) only where it can help, and only once the list was answered
  // again after this outcome, without error, and still says this connector needs reconnecting.
  // An answer in the same millisecond as the outcome counts only if it is not the one already held.
  const reread = check.data?.connectors.find((c) => c.id === connector.id);
  const reconciled =
    attempt !== undefined &&
    check.dataUpdatedAt >= attempt.settledAt &&
    check.dataUpdatedAt > attempt.listAnsweredAt &&
    check.fetchStatus === "idle" &&
    !check.isError &&
    reread?.needsReconnect === true;
  const again = !pending && result !== null && SAME_KEY.has(result.kind) && reconciled;
  const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
  const words = result ? RESULT_WORDS[result.kind] : null;
  return (
    <div className="col" style={{ gap: 14, padding: 20 }}>
      <h2 className="h2" style={{ margin: 0 }}>
        {t("reconnectTitle", { name })}
      </h2>
      {!result && !pending && (
        <>
          <p className="s13" style={{ margin: 0 }}>
            {t("reconnectBody", { name })}
          </p>
          <p className="s13 sub" style={{ margin: 0 }}>
            {t("reconnectKeeps")}
          </p>
        </>
      )}
      <div role="status" aria-busy={pending} className="col" style={{ gap: 8 }}>
        {pending && (
          <span>
            <Chip tone="warn">{t("reconnectPending")}</Chip>
          </span>
        )}
        {!pending && words && (
          <>
            <span>
              <Chip tone={words[2]}>{t(words[0])}</Chip>
            </span>
            <p className="s13" style={{ margin: 0 }}>
              {t(words[1], { name })}
            </p>
          </>
        )}
      </div>
      {!pending && (
        <div className="row wrap">
          <Button onClick={onClose}>{t(result ? "reconnectClose" : "reconnectCancel")}</Button>
          {!result && (
            <Button variant="primary" onClick={send}>
              {t("reconnectConfirm")}
            </Button>
          )}
          {result?.kind === "done" && (
            <Button variant="primary" onClick={() => openExternal(result.link)}>
              {t("reconnectOpenAgain")}
            </Button>
          )}
          {again && (
            <span className="col" style={{ gap: 4, alignItems: "flex-start" }}>
              {/* Inert, still focusable, until the server's requested wait is over. */}
              <Button
                variant="primary"
                aria-disabled={waitS > 0 || undefined}
                aria-describedby={waitS > 0 ? waitId : undefined}
                onClick={waitS > 0 ? undefined : send}
              >
                {t("reconnectTryAgain")}
              </Button>
              {waitS > 0 && (
                <span id={waitId} className="small muted">
                  {t("reconnectTryAgainIn", { s: waitS })}
                </span>
              )}
            </span>
          )}
          {result?.kind === "signed-out" && (
            <Link className="btn-p" to="/login" state={from ? { from } : undefined}>
              {t("reconnectSignIn")}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
