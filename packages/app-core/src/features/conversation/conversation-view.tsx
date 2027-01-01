import type { MediaRef } from "@dewee/core";
import { Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useT } from "../../runtime";
import { useReadFailure } from "../../shared/read-failure";
import { RetryAction } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import { laneMessages } from "../agents/messages";
import { isRunActive, type RunState } from "./chat-reducer";
import { Composer, type ComposerItem } from "./composer";
import type { DemoPin } from "./demo-store";
import { useReadReason } from "./errors";
import { FindProvider } from "./find-in-conversation";
import { AgentFileOpening, OwnFileOpening, useAgentFileScope, useOwnFileScope } from "./markdown-text";
import type { MessageHandlers } from "./message-item";
import { MessageList, type OlderMessages } from "./message-list";
import { convMessages, roomMessages } from "./messages";
import { SelectProvider } from "./select-messages";
import { SetupAnsweringContext } from "./setup-answering";
import { SignInLink } from "./sign-in-link";
import type { ChatMessage } from "./types";
import { WidgetActionsContext } from "./ui-helpers";
import type { SetupAnswering } from "./use-setup-actions";
import "./conversation.css";
import { useCertificateCopy } from "../start/use-certificate-warning";

/** What a conversation surface needs, whether backed by an agent session or local demo data. */
export interface ConversationModel {
  messages: ChatMessage[];
  run: RunState | null;
  connection: string;
  historyStatus: "pending" | "error" | "success";
  /** Why history failed; decides between access, update and retry guidance. */
  historyError?: unknown;
  /** A person's Try again of the history is in flight; the failure stays shown meanwhile. */
  historyBusy?: boolean;
  reloadHistory(): unknown;
  stopError: boolean;
  /** `media`: files already uploaded for the message; only agent conversations take them. */
  send(text: string, toAgentId?: string, media?: MediaRef[]): void;
  retry?(id: string): void;
  discard?(id: string): void;
  stop(): void;
  /** Absent when the run was not asked by a message, so there is nothing to ask again. */
  retryRun?(): void;
  dismissRun(): void;
  /** Earlier messages the person can ask for; absent when there are none or the transport cannot page. */
  older?: OlderMessages;
  /** Messages are only kept on this device (demo person-to-person DMs). */
  localOnly?: boolean;
  /**
   * The person's own agent conversation, as its session key: set only there, never for a shared
   * room. Agent file links in it open (`chat.file.open`) while the capability is on.
   */
  ownSessionKey?: string;
  /** Answering the setup cards of the person's own conversation; absent, they are only shown. */
  setup?: SetupAnswering;
  /** Cards here take answers once the person signs in again, which asks for the permission. */
  signInForSetup?: boolean;
}

/** Person-to-person conversation from demo samples; there is no client RPC method for it yet. */
export function useLocalConversation(seed: ChatMessage[]): ConversationModel {
  const me = useSession((s) => s.user);
  const [extra, setExtra] = useState<ChatMessage[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different conversation starts without this one's local messages
  useEffect(() => setExtra([]), [seed]);
  const messages = useMemo(() => [...seed, ...extra], [seed, extra]);
  const noop = useCallback(() => {}, []);
  return {
    messages,
    run: null,
    connection: "connected",
    historyStatus: "success",
    reloadHistory: noop,
    stopError: false,
    localOnly: true,
    send: (text) =>
      text.trim() &&
      setExtra((x) => [...x, { id: `l-${Date.now()}`, author: { kind: "me", name: me?.name ?? "" }, text: text.trim(), at: Date.now() }]),
    stop: noop,
    retryRun: noop,
    dismissRun: noop,
  };
}

/**
 * History failed, explained by the shared read rule: an expired session, no access, no
 * membership, an unreadable reply, or a failure worth retrying. Try again only when it can
 * help, after any wait the server asked for, and in place while it runs (`busy`).
 */
function HistoryFailure({ error, onRetry, busy }: { error: unknown; onRetry(): void; busy: boolean }) {
  const t = useT(convMessages);
  const tr = useT(roomMessages);
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  const reasonOf = useReadReason();
  const certificate = useCertificateCopy();
  switch (failure.kind) {
    case "signed-out":
      return <StateNotice title={tl("signedOutTitle")} body={tl("signedOutBody")} action={<SignInLink />} />;
    case "denied":
      return <StateNotice tone="bad" title={t("deniedTitle")} body={t("deniedBody")} />;
    case "not-member":
      return (
        <StateNotice
          tone="bad"
          title={tl("notMemberTitle")}
          body={tl("notMemberBody")}
          action={
            <Link className="btn-p btn-sm" to="/">
              {tl("backHome")}
            </Link>
          }
        />
      );
    case "unreadable":
      return <StateNotice tone="bad" title={t("unreadableTitle")} body={t("unreadableBody")} />;
  }
  if (!failure.retryable) return <StateNotice tone="bad" title={t("refusedTitle")} body={reasonOf(error, failure)} />;
  return (
    <StateNotice
      tone="bad"
      title={t("historyError")}
      body={failure.noAnswer ? certificate.body(tr("noAnswer")) : undefined}
      action={<RetryAction failure={failure} error={error} onRetry={onRetry} busy={busy} />}
    />
  );
}

export function PinStrip({ pins, onOpenApp }: { pins: DemoPin[]; onOpenApp?(appId: string): void }) {
  const t = useT(roomMessages);
  if (pins.length === 0) return null;
  return (
    <section className="pins" aria-label={t("pinned")}>
      <span className="eyebrow" style={{ alignSelf: "center" }} aria-hidden="true">
        {t("pinned")}
      </span>
      {pins.map((p) => {
        const inner = (
          <>
            {p.live && <span className="live" aria-hidden="true" />}
            {p.label}
            {p.live && <span className="sr"> ({t("live")})</span>}
          </>
        );
        return p.appId && onOpenApp ? (
          <button key={p.id} type="button" className="pin" onClick={() => onOpenApp(p.appId!)}>
            {inner}
          </button>
        ) : (
          <Link key={p.id} className="pin" to={p.href ?? "/apps"}>
            {inner}
          </Link>
        );
      })}
    </section>
  );
}

/**
 * The conversation column shared by rooms, DMs and the compact layout: header, pins,
 * offline banner, accessible message log and composer.
 */
export function ConversationView({
  model,
  header,
  pins,
  footer,
  agentName,
  names,
  agents,
  referenceAgents,
  apps,
  onOpenApp,
  onOpenThread,
  onViewSteps,
  draftKey,
  placeholder,
  emptyBody,
  compact,
  minimal,
  label,
}: {
  model: ConversationModel;
  header: ReactNode;
  pins?: ReactNode;
  /** Shown between the log and the composer (typing indicator). */
  footer?: ReactNode;
  agentName: string;
  names: string[];
  agents?: ComposerItem[];
  referenceAgents?: ComposerItem[];
  apps?: ComposerItem[];
  onOpenApp?(appId: string): void;
  onOpenThread?(threadId: string): void;
  /** Offered on agent replies that carry their run id; absent where steps cannot be read. */
  onViewSteps?(runId: string, opener?: HTMLElement): void;
  draftKey: string;
  placeholder: string;
  emptyBody: string;
  compact?: boolean;
  minimal?: boolean;
  label: string;
}) {
  const t = useT(convMessages);
  const handlers = useMemo<MessageHandlers>(
    () => ({ onRetry: model.retry, onDiscard: model.discard, onOpenThread, onViewSteps }),
    [model.retry, model.discard, onOpenThread, onViewSteps],
  );
  const widgetActions = useMemo(() => ({ openApp: onOpenApp }), [onOpenApp]);
  const fileScope = useAgentFileScope(model.ownSessionKey);
  const ownFileScope = useOwnFileScope(model.ownSessionKey);
  const offline = model.connection !== "connected";

  const listShown = model.historyStatus !== "pending" && (model.historyStatus !== "error" || model.messages.length > 0);

  let content: ReactNode;
  if (model.historyStatus === "pending") {
    content = (
      <div className="cv-list">
        <span className="sr">{t("loading")}</span>
        <Skeleton lines={4} />
      </div>
    );
  } else {
    // Setup cards kept on this device are not the conversation: alone, they never hide that it could not be read.
    const unread = model.historyStatus === "error" && !model.messages.some((m) => !m.setupCard);
    const failure = unread && (
      <HistoryFailure error={model.historyError} onRetry={() => void model.reloadHistory()} busy={!!model.historyBusy} />
    );
    const list = (
      <MessageList
        label={label}
        messages={model.messages}
        run={model.run}
        agentName={agentName}
        names={names}
        compact={compact}
        handlers={handlers}
        onRetryRun={model.retryRun}
        onDismissRun={model.dismissRun}
        older={model.older}
        empty={<StateNotice title={t("emptyRoom")} body={emptyBody} />}
      />
    );
    if (!failure) content = list;
    else if (model.messages.length === 0) content = <div className="cv-list">{failure}</div>;
    else
      content = (
        <>
          <div className="cv-list-notice">{failure}</div>
          {list}
        </>
      );
  }

  const view = (
    <AgentFileOpening.Provider value={fileScope}>
      <OwnFileOpening.Provider value={ownFileScope}>
        <WidgetActionsContext.Provider value={widgetActions}>
          <section className="cv-main" aria-label={label}>
            {header}
            {pins}
            {offline && (
              <div className="cv-banner" role="status">
                {t("offline")}
              </div>
            )}
            {content}
            {footer}
            {model.stopError && (
              <div className="small" role="alert" style={{ padding: "0 22px", color: "var(--danger)" }}>
                {t("stopFailed")}
              </div>
            )}
            {model.localOnly && model.messages.some((m) => m.id.startsWith("l-")) && (
              <div className="small muted" style={{ padding: "0 22px" }}>
                {t("localOnly")}
              </div>
            )}
            <Composer
              draftKey={draftKey}
              placeholder={placeholder}
              onSend={(text, media) => model.send(text, undefined, media)}
              running={isRunActive(model.run)}
              onStop={model.stop}
              agents={agents}
              referenceAgents={referenceAgents}
              apps={apps}
              onOpenApp={onOpenApp}
              minimal={minimal}
            />
          </section>
        </WidgetActionsContext.Provider>
      </OwnFileOpening.Provider>
    </AgentFileOpening.Provider>
  );
  const answering = (
    <SetupAnsweringContext.Provider value={model.setup ?? (model.signInForSetup ? "sign-in" : null)}>{view}</SetupAnsweringContext.Provider>
  );
  const available = listShown && model.messages.length > 0;
  return (
    <FindProvider available={available}>
      <SelectProvider conversation={draftKey} available={available}>
        {answering}
      </SelectProvider>
    </FindProvider>
  );
}
