import { type ConnectionState, isNoAnswer, relayCodeOf } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { onlineManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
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
 * signed-in server. A reply without a link is unreadable.
 */
export function reconnectLink(raw: unknown): string {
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

export interface ReconnectRequest {
  connectorId: string;
  /** One per person's reconnect action; the same key is sent again on that action's Try again. */
  idempotencyKey: string;
}

/**
 * Reconnects one connector: asks the server for the Dewee console page where an owner or admin
 * authorizes it again. Never retried automatically and never paused for the network (a paused
 * request would be sent later without the person). Whatever the outcome, the connector list is
 * read again, without waiting for it, so the link opens at once.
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
    onSettled: () => {
      if (onlineManager.isOnline()) void qc.invalidateQueries({ queryKey: [ws, "connectors.list"] });
    },
  });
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
 * What a failed reconnect means, by the rules every lane shares for side effects
 * (`classifyEffect`). Only a definite refusal is final. No answer, a server failure, a reply
 * that could not be read and any code this client does not know are an unknown outcome: the
 * server may have written its audit row, so Try again sends the same key, which the server
 * answers with the same link. A link the hosts or this client refused is never opened and
 * never asked for again.
 */
export function reconnectFailure(err: unknown, connection: ConnectionState): Exclude<ReconnectResult, { kind: "done" }> {
  if (err instanceof RefusedLinkError || relayCodeOf(err) === HANDOFF_REFUSED) return { kind: "link-refused" };
  if (err instanceof UnreadableReplyError) return { kind: "unknown" };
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
 * One reconnect action, from confirmation to answer, inside the screen's dialog. The idempotency
 * key is made when the person confirms, kept for this action's Try again, and dropped with the
 * dialog, so a new action always sends a new key. On success the console link opens through the
 * host's trusted path (`openExternal`: the system browser on desktop, a new tab without an opener
 * on web), and stays offered as a button, since a browser may block a window opened after a
 * wait. One status region, always present, announces the pending state and the outcome.
 */
export function ReconnectFlow({ connector, onClose }: { connector: LiveConnector; onClose: () => void }) {
  const t = useT(pluginsMessages);
  const { transport, openExternal } = useRuntime();
  const location = useLocation();
  const reconnect = useReconnectConnector();
  // The list as read again after the answer: Try again waits for it, as any re-check does.
  const check = useConnectors();
  const key = useRef<string | null>(null);
  const [result, setResult] = useState<ReconnectResult | null>(null);
  const name = connector.name;
  const send = () => {
    if (reconnect.isPending) return;
    key.current ??= newReconnectKey();
    setResult(null);
    reconnect.mutate(
      { connectorId: connector.id, idempotencyKey: key.current },
      {
        onSuccess: (link) => {
          setResult({ kind: "done", link });
          openExternal(link);
        },
        onError: (err) => setResult(reconnectFailure(err, transport.state())),
      },
    );
  };
  const pending = reconnect.isPending;
  // Try again (with the same key) only where it can help, and only once the list was read again
  // without error and still says this connector needs reconnecting.
  const reread = check.data?.connectors.find((c) => c.id === connector.id);
  const reconciled = check.fetchStatus === "idle" && !check.isError && reread?.needsReconnect === true;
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
            <Button variant="primary" onClick={send}>
              {t("reconnectTryAgain")}
            </Button>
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
