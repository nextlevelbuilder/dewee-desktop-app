import { type ConnectionState, isNoAnswer, RpcError, relayCodeOf } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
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
import { useConnectors } from "./use-inventory";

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

/**
 * The link of a reconnect answer (`{handoffUrl, expiresAt}`), checked once more where it is
 * opened: an absolute https URL with no user info. Each host already checked that it is on the
 * signed-in server. A link the mapping refused (`linkRefused`) is refused here too; a reply
 * without a link is unreadable.
 */
export function reconnectLink(raw: unknown): string {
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
  return link.href;
}

/** A fresh idempotency key for one reconnect action. */
export function newReconnectKey(): string {
  return globalThis.crypto.randomUUID();
}

export type ReconnectResult =
  | { kind: "done"; link: string }
  | { kind: "unknown" }
  | { kind: "signed-out" }
  | { kind: "owner-only" }
  | { kind: "denied" }
  | { kind: "gone" }
  | { kind: "off" }
  | { kind: "busy" }
  | { kind: "final" }
  | { kind: "link-refused" };

/**
 * One person's reconnect action on one connector: its key, whether it is in flight, and its
 * outcome. It lives above the dialog (one store per query client, so per signed-in app), so
 * closing the dialog while it is in flight, or after an unknown outcome, never drops the key:
 * opening the dialog again resumes the same action, and its Try again sends the same key.
 */
export interface ReconnectAttempt {
  key: string;
  pending: boolean;
  result: ReconnectResult | null;
  /** How many times the connector list had been answered when this attempt settled. */
  listAnswers: number;
  /** When Try again may be pressed: the server's requested wait after the answer. */
  readyAt: number;
}

/** Outcomes kept when the dialog closes: the write may have happened, or may still be asked again with its key. */
const KEPT: ReadonlySet<ReconnectResult["kind"]> = new Set(["unknown", "busy"]);

class ReconnectAttempts {
  private readonly attempts = new Map<string, ReconnectAttempt>();
  private readonly listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  get(ws: string, connectorId: string): ReconnectAttempt | undefined {
    return this.attempts.get(slot(ws, connectorId));
  }
  set(ws: string, connectorId: string, attempt: ReconnectAttempt | undefined) {
    if (attempt) this.attempts.set(slot(ws, connectorId), attempt);
    else this.attempts.delete(slot(ws, connectorId));
    for (const listener of this.listeners) listener();
  }
  /** The dialog closed: forget an action that is over, keep one in flight or not confirmed. */
  closed(ws: string, connectorId: string) {
    const attempt = this.get(ws, connectorId);
    if (attempt && !attempt.pending && !(attempt.result && KEPT.has(attempt.result.kind))) this.set(ws, connectorId, undefined);
  }
}

const slot = (ws: string, connectorId: string) => `${ws}\u0000${connectorId}`;
const stores = new WeakMap<QueryClient, ReconnectAttempts>();

/** The reconnect actions of this app's query client. */
export function reconnectAttempts(qc: QueryClient): ReconnectAttempts {
  let store = stores.get(qc);
  if (!store) {
    store = new ReconnectAttempts();
    stores.set(qc, store);
  }
  return store;
}

function useAttempt(ws: string, connectorId: string): ReconnectAttempt | undefined {
  const store = reconnectAttempts(useQueryClient());
  return useSyncExternalStore(store.subscribe, () => store.get(ws, connectorId));
}

export interface ReconnectRequest {
  /** The workspace the action was confirmed in; its outcome is kept under it. */
  ws: string;
  connectorId: string;
  /** One per person's reconnect action; the same key is sent again on that action's Try again. */
  idempotencyKey: string;
}

/**
 * Reconnects one connector: asks the server for the Dewee console page where an owner or admin
 * authorizes it again. Never retried automatically and never paused for the network (a paused
 * request would be sent later without the person). The outcome is written to the action's
 * attempt whether or not the dialog is still open, and the connector list is read again every
 * time, without waiting for it, so the link opens at once.
 */
export function useReconnectConnector() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  return useMutation({
    mutationKey: [ws, "connectors.reconnect"],
    retry: false,
    networkMode: "always",
    mutationFn: async ({ connectorId, idempotencyKey }: ReconnectRequest) =>
      reconnectLink(await transport.request("connectors.reconnect", { connectorId, idempotencyKey })),
    onSettled: (link, err, { ws: at, connectorId, idempotencyKey }) => {
      const listKey = [at, "connectors.list"];
      const result: ReconnectResult = link !== undefined && !err ? { kind: "done", link } : reconnectFailure(err, transport.state());
      const wait = err instanceof RpcError ? (err.retryAfterMs ?? 0) : 0;
      reconnectAttempts(qc).set(at, connectorId, {
        key: idempotencyKey,
        pending: false,
        result,
        listAnswers: qc.getQueryState(listKey)?.dataUpdateCount ?? 0,
        readyAt: Date.now() + wait,
      });
      // The list is read as `networkMode: "always"`, so this is asked online or not; a read that
      // fails leaves Try again hidden.
      void qc.invalidateQueries({ queryKey: listKey });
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

/** Whole seconds until `at`, ticking once a second while there are any. */
function useSecondsUntil(at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (now >= at) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, at - now));
    return () => clearTimeout(timer);
  }, [now, at]);
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * One reconnect action, from confirmation to answer, inside the screen's dialog. The idempotency
 * key is made when the person confirms and kept in the action's attempt (`ReconnectAttempt`),
 * which outlives the dialog while the action is in flight or not confirmed; an action that is over
 * is forgotten when the dialog closes, so a new action sends a new key. On success the console
 * link opens through the host's trusted path (`openExternal`: the system browser on desktop, a new
 * tab without an opener on web) if the dialog is still open, and stays offered as a button, since
 * a browser may block a window opened after a wait. One status region, always present, announces
 * the pending state and the outcome.
 */
export function ReconnectFlow({ connector, onClose }: { connector: LiveConnector; onClose: () => void }) {
  const t = useT(pluginsMessages);
  const { openExternal } = useRuntime();
  const qc = useQueryClient();
  const location = useLocation();
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const reconnect = useReconnectConnector();
  const attempt = useAttempt(ws, connector.id);
  // The list as read again after the answer: Try again waits for it, as any re-check does.
  const check = useConnectors();
  const waitId = useId();
  const name = connector.name;
  const pending = attempt?.pending === true;
  const result = attempt?.result ?? null;
  const waitS = useSecondsUntil(attempt?.readyAt ?? 0);
  const send = () => {
    const store = reconnectAttempts(qc);
    const current = store.get(ws, connector.id);
    if (current?.pending) return;
    const key = current?.key ?? newReconnectKey();
    store.set(ws, connector.id, { key, pending: true, result: null, listAnswers: 0, readyAt: 0 });
    reconnect.mutate({ ws, connectorId: connector.id, idempotencyKey: key }, { onSuccess: (link) => openExternal(link) });
  };
  // Try again (with the same key) only where it can help, and only once the list was answered
  // again after this outcome, without error, and still says this connector needs reconnecting.
  const reread = check.data?.connectors.find((c) => c.id === connector.id);
  const answers = qc.getQueryState(check.queryKey)?.dataUpdateCount ?? 0;
  const reconciled =
    attempt !== undefined &&
    answers > attempt.listAnswers &&
    check.fetchStatus === "idle" &&
    !check.isError &&
    reread?.needsReconnect === true;
  const again = !pending && (result?.kind === "busy" || result?.kind === "unknown") && reconciled;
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
